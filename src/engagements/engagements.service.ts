import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, MoreThan, Not, Repository } from 'typeorm';
import { Engagement, EngagementStatus } from './entities/engagement.entity';
import { Milestone } from './entities/milestone.entity';
import { CreateEngagementDto } from './dto/create-engagement.dto';
import { UpdateEngagementDto } from './dto/update-engagement.dto';

export type ActivityType =
  | 'audit'
  | 'milestone'
  | 'note'
  | 'chain';

export interface ActivityItem {
  id: string;
  type: ActivityType;
  timestamp: string;
  visibility: 'internal' | 'company';
  data: Record<string, any>;
}

export interface ActivityFeed {
  items: ActivityItem[];
  nextCursor: string | null;
}

export interface FindAllOptions {
  q?: string;
  status?: EngagementStatus;
  limit?: number;
  offset?: number;
}

export interface ExportOptions {
  q?: string;
  status?: EngagementStatus;
  companyId: string;
}

export interface ExclusivityStatus {
  active: boolean;
  exclusiveUntil: Date | null;
}

export type EngagementProposalStatus = 'pending' | 'accepted' | 'rejected';

export interface EngagementProposalMilestone {
  title: string;
  percentage: number;
}

export interface EngagementProposal {
  id: string;
  engagementId: string;
  proposedFee: number;
  milestones: EngagementProposalMilestone[];
  status: EngagementProposalStatus;
  createdBy: string;
  createdAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
}

export interface CreateProposalInput {
  proposedFee: number;
  milestones: EngagementProposalMilestone[];
  createdBy: string;
}

export type ExtensionRequestStatus = 'pending' | 'approved' | 'declined';

export interface ExtensionRequest {
  id: string;
  engagementId: string;
  milestoneId: string | null;
  requestedBy: string;
  previousDate: string | null;
  newDate: string;
  reason: string;
  status: ExtensionRequestStatus;
  createdAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
}

export interface CreateExtensionRequestInput {
  newDate: string;
  reason: string;
  milestoneId?: string | null;
  recruiterId: string;
}

export interface DecideExtensionRequestInput {
  companyId: string;
  decisionNote?: string | null;
}

const EXCLUSIVITY_NOTICE_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

const CSV_COLUMNS = [
  'id',
  'title',
  'status',
  'amount',
  'token',
  'createdAt',
  'updatedAt',
] as const;

function escapeCsvValue(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  const str = value instanceof Date ? value.toISOString() : String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

@Injectable()
export class EngagementsService {
  private readonly candidateSubmissions = new Map<string, CandidateSubmission>();
  private readonly extensionRequests = new Map<string, ExtensionRequest>();

  constructor(
    @InjectRepository(Engagement)
    private readonly engagementRepository: Repository<Engagement>,
    @InjectRepository(Milestone)
    private readonly milestoneRepository: Repository<Milestone>,
  ) {}

  async create(createEngagementDto: CreateEngagementDto): Promise<Engagement> {
    await this.assertNoActiveExclusivity(createEngagementDto);

    const engagement = this.engagementRepository.create({
      ...createEngagementDto,
      status: EngagementStatus.DRAFT,
      inviteExpiresAt: this.computeInviteExpiry(),
    });

    const { score, flagged } = await this.computeRiskScore(engagement);
    (engagement as any).riskScore = score;
    (engagement as any).riskFlagged = flagged;

    return this.engagementRepository.save(engagement);
  }

  /**
   * Rejects a new engagement when another recruiter already holds an active
   * exclusivity window for the same company + job title.
   */
  private async assertNoActiveExclusivity(
    dto: CreateEngagementDto,
  ): Promise<void> {
    const companyId = (dto as any).companyId;
    const title = (dto as any).title;
    const recruiterId = (dto as any).recruiterId;

    if (!companyId || !title) {
      return;
    }

    const conflicting = await this.engagementRepository.findOne({
      where: {
        companyId,
        title,
        exclusiveUntil: MoreThan(new Date()),
        ...(recruiterId ? { recruiterId: Not(recruiterId) } : {}),
      } as any,
    });

    if (conflicting) {
      throw new ConflictException({
        statusCode: 409,
        error: 'ENGAGEMENT_EXCLUSIVITY_CONFLICT',
        message: `An exclusive engagement for "${title}" is active until ${new Date(
          conflicting.exclusiveUntil as Date,
        ).toISOString()}`,
      });
    }
  }

  /**
   * Exclusivity end date may only be shortened without recruiter consent.
   */
  private assertExclusivityChangeAllowed(
    current: Date | null | undefined,
    next: Date | null | undefined,
    recruiterConsent: boolean,
  ): void {
    if (!current || !next || recruiterConsent) {
      return;
    }
    if (new Date(next).getTime() > new Date(current).getTime()) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'ENGAGEMENT_EXCLUSIVITY_EXTENSION_FORBIDDEN',
        message:
          'Exclusivity end date can only be shortened without recruiter consent',
      });
    }
  }

  getExclusivityStatus(engagement: Engagement): ExclusivityStatus {
    const exclusiveUntil = (engagement as any).exclusiveUntil ?? null;
    return {
      active: !!exclusiveUntil && new Date(exclusiveUntil).getTime() > Date.now(),
      exclusiveUntil,
    };
  }

  /**
   * Returns engagements whose exclusivity ends within the next 3 days so both
   * parties can be notified ahead of expiry.
   */
  async findExclusivityExpiringSoon(): Promise<Engagement[]> {
    const now = new Date();
    const horizon = new Date(now.getTime() + EXCLUSIVITY_NOTICE_DAYS * DAY_MS);
    return this.engagementRepository.find({
      where: {
        exclusiveUntil: MoreThan(now),
      } as any,
    }).then((rows) =>
      rows.filter((row) => {
        const until = (row as any).exclusiveUntil;
        return until && new Date(until).getTime() <= horizon.getTime();
      }),
    );
  }

  /**
   * Recruiter submits a deadline extension request for an engagement target
   * date or a specific milestone due date. Only one pending request is allowed
   * per engagement or milestone.
   */
  async createExtensionRequest(
    engagementId: string,
    input: CreateExtensionRequestInput,
  ): Promise<ExtensionRequest> {
    const engagement = await this.findOne(engagementId);

    if ((engagement as any).recruiterId !== input.recruiterId) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'ENGAGEMENT_EXTENSION_FORBIDDEN',
        message: 'Only the engagement recruiter can request a deadline extension',
      });
    }

    const newDate = new Date(input.newDate);
    if (Number.isNaN(newDate.getTime())) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'ENGAGEMENT_EXTENSION_INVALID_DATE',
        message: 'A valid new date is required',
      });
    }

    if (!input.reason || !input.reason.trim()) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'ENGAGEMENT_EXTENSION_REASON_REQUIRED',
        message: 'A reason is required for an extension request',
      });
    }

    const milestoneId = input.milestoneId ?? null;
    let previousDate: string | null = null;

    if (milestoneId) {
      const milestone = await this.milestoneRepository.findOne({
        where: { id: milestoneId, engagementId } as any,
      });
      if (!milestone) {
        throw new NotFoundException(`Milestone ${milestoneId} not found`);
      }
      const due = (milestone as any).dueDate ?? null;
      previousDate = due ? new Date(due).toISOString() : null;
    } else {
      const target = (engagement as any).targetStartDate ?? null;
      previousDate = target ? new Date(target).toISOString() : null;
    }

    const hasPending = Array.from(this.extensionRequests.values()).some(
      (req) =>
        req.engagementId === engagementId &&
        req.milestoneId === milestoneId &&
        req.status === 'pending',
    );
    if (hasPending) {
      throw new ConflictException({
        statusCode: 409,
        error: 'ENGAGEMENT_EXTENSION_PENDING_EXISTS',
        message:
          'A pending extension request already exists for this engagement or milestone',
      });
    }

    const now = new Date();
    const request: ExtensionRequest = {
      id: this.generateId(),
      engagementId,
      milestoneId,
      requestedBy: input.recruiterId,
      previousDate,
      newDate: newDate.toISOString(),
      reason: input.reason.trim(),
      status: 'pending',
      createdAt: now.toISOString(),
      decidedBy: null,
      decidedAt: null,
      decisionNote: null,
    };

    this.extensionRequests.set(request.id, request);

    await this.recordCandidateAudit(engagementId, 'extension.requested', {
      requestId: request.id,
      milestoneId,
      previousDate,
      newDate: request.newDate,
      reason: request.reason,
      requestedBy: request.requestedBy,
    });

    return request;
  }

  /**
   * Company owner approves a pending extension request. On approval the target
   * date or milestone due date is updated and the overdue flag is cleared.
   */
  async approveExtensionRequest(
    engagementId: string,
    requestId: string,
    input: DecideExtensionRequestInput,
  ): Promise<ExtensionRequest> {
    const request = await this.getPendingExtensionRequestForCompany(
      engagementId,
      requestId,
      input.companyId,
    );

    const newDate = new Date(request.newDate);

    if (request.milestoneId) {
      const milestone = await this.milestoneRepository.findOne({
        where: { id: request.milestoneId, engagementId } as any,
      });
      if (!milestone) {
        throw new NotFoundException(`Milestone ${request.milestoneId} not found`);
      }
      (milestone as any).dueDate = newDate;
      (milestone as any).overdue = false;
      await this.milestoneRepository.save(milestone);
    } else {
      const engagement = await this.findOne(engagementId);
      (engagement as any).targetStartDate = newDate;
      (engagement as any).overdue = false;
      await this.engagementRepository.save(engagement);
    }

    request.status = 'approved';
    request.decidedBy = input.companyId;
    request.decidedAt = new Date().toISOString();
    request.decisionNote = input.decisionNote ?? null;
    this.extensionRequests.set(request.id, request);

    await this.recordCandidateAudit(engagementId, 'extension.approved', {
      requestId: request.id,
      milestoneId: request.milestoneId,
      newDate: request.newDate,
      decidedBy: request.decidedBy,
      decisionNote: request.decisionNote,
    });

    return request;
  }

  /**
   * Company owner declines a pending extension request. The reason remains
   * visible to the recruiter on the stored request.
   */
  async declineExtensionRequest(
    engagementId: string,
    requestId: string,
    input: DecideExtensionRequestInput,
  ): Promise<ExtensionRequest> {
    const request = await this.getPendingExtensionRequestForCompany(
      engagementId,
      requestId,
      input.companyId,
    );

    request.status = 'declined';
    request.decidedBy = input.companyId;
    request.decidedAt = new Date().toISOString();
    request.decisionNote = input.decisionNote ?? null;
    this.extensionRequests.set(request.id, request);

    await this.recordCandidateAudit(engagementId, 'extension.declined', {
      requestId: request.id,
      milestoneId: request.milestoneId,
      reason: request.reason,
      decidedBy: request.decidedBy,
      decisionNote: request.decisionNote,
    });

    return request;
  }

  private async getPendingExtensionRequestForCompany(
    engagementId: string,
    requestId: string,
    companyId: string,
  ): Promise<ExtensionRequest> {
    const engagement = await this.findOne(engagementId);

    if ((engagement as any).companyId !== companyId) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'ENGAGEMENT_EXTENSION_FORBIDDEN',
        message: 'Only the engagement company owner can decide extension requests',
      });
    }

    const request = this.extensionRequests.get(requestId);
    if (!request || request.engagementId !== engagementId) {
      throw new NotFoundException(`Extension request ${requestId} not found`);
    }

    if (request.status !== 'pending') {
      throw new ConflictException({
        statusCode: 409,
        error: 'ENGAGEMENT_EXTENSION_ALREADY_DECIDED',
        message: 'This extension request has already been decided',
      });
    }

    return request;
  }

  /**
   * Submits a candidate to an engagement. Only the engagement's recruiter may
   * submit candidates; the submission starts in the SUBMITTED stage.
   */
  async submitCandidate(
    engagementId: string,
    input: SubmitCandidateInput,
  ): Promise<CandidateSubmission> {
    const engagement = await this.findOne(engagementId);

    if ((engagement as any).recruiterId !== input.recruiterId) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'ENGAGEMENT_CANDIDATE_FORBIDDEN',
        message: 'Only the engagement recruiter can submit candidates',
      });
    }

    const now = new Date();
    const submission: CandidateSubmission = {
      id: this.generateId(),
      engagementId,
      recruiterId: input.recruiterId,
      name: input.name,
      resumeKey: input.resumeKey,
      stage: 'SUBMITTED',
      notes: input.notes ?? null,
      createdAt: now,
      updatedAt: now,
    };

    this.candidateSubmissions.set(submission.id, submission);

    await this.recordCandidateAudit(engagementId, 'candidate.submitted', {
      candidateId: submission.id,
      recruiterId: submission.recruiterId,
      name: submission.name,
      stage: submission.stage,
    });

    return submission;
  }

  /**
   * Moves a candidate through the pipeline. Only the engagement's company may
   * change stages. Every change is audited and the recruiter is notified.
   * Marking a candidate HIRED pre-fills the placed-candidate details.
   */
  async changeCandidateStage(
    engagementId: string,
    candidateId: string,
    input: ChangeCandidateStageInput,
  ): Promise<CandidateSubmission> {
    const engagement = await this.findOne(engagementId);

    if ((engagement as any).companyId !== input.companyId) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'ENGAGEMENT_CANDIDATE_FORBIDDEN',
        message: 'Only the engagement company can change candidate stages',
      });
    }

    if (!CANDIDATE_STAGES.includes(input.stage)) {
      throw new ConflictException({
        statusCode: 409,
        error: 'ENGAGEMENT_CANDIDATE_INVALID_STAGE',
        message: `Invalid candidate stage: ${input.stage}`,
      });
    }

    const submission = this.candidateSubmissions.get(candidateId);
    if (!submission || submission.engagementId !== engagementId) {
      throw new NotFoundException(`Candidate 

/* … truncated 12117 chars — edit only what you need near the top … */
