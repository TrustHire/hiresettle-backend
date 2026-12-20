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

export interface ReassignEngagementInput {
  targetCompanyMemberId: string;
  companyId: string;
  reassignedBy?: string;
}

export interface ReassignEngagementResult {
  engagementId: string;
  previousOwnerId: string | null;
  newOwnerId: string;
  reassignedAt: string;
}

export interface BulkReassignResult {
  memberId: string;
  reassigned: ReassignEngagementResult[];
  skipped: string[];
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
   * Reassigns an engagement to another active member of the same company.
   * Approval rights and notifications move to the new owner and the change is
   * recorded in the engagement audit log.
   */
  async reassignEngagement(
    engagementId: string,
    input: ReassignEngagementInput,
  ): Promise<ReassignEngagementResult> {
    const engagement = await this.findOne(engagementId);
    const target = await this.assertActiveCompanyMember(
      input.targetCompanyMemberId,
      input.companyId,
    );

    const previousOwnerId =
      (engagement as any).companyMemberId ??
      (engagement as any).ownerId ??
      null;

    if (previousOwnerId === target.id) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'ENGAGEMENT_REASSIGN_SAME_OWNER',
        message: 'Engagement is already owned by the target company member',
      });
    }

    const reassignedAt = new Date();
    (engagement as any).companyMemberId = target.id;
    (engagement as any).ownerId = target.id;
    (engagement as any).approverId = target.id;
    (engagement as any).notificationRecipientId = target.id;
    (engagement as any).reassignedAt = reassignedAt;
    await this.engagementRepository.save(engagement);

    await this.recordAuditLog(engagementId, {
      action: 'engagement.reassigned',
      previousOwnerId,
      newOwnerId: target.id,
      reassignedBy: input.reassignedBy ?? null,
      timestamp: reassignedAt.toISOString(),
    });

    await this.notifyRecruiterOfNewPointOfContact(engagement, target.id);

    return {
      engagementId,
      previousOwnerId,
      newOwnerId: target.id,
      reassignedAt: reassignedAt.toISOString(),
    };
  }

  /**
   * Offboarding helper: reassigns every open engagement owned by a member to
   * the given target company member.
   */
  async bulkReassignOpenEngagements(
    memberId: string,
    input: ReassignEngagementInput,
  ): Promise<BulkReassignResult> {
    const target = await this.assertActiveCompanyMember(
      input.targetCompanyMemberId,
      input.companyId,
    );

    if (memberId === target.id) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'ENGAGEMENT_REASSIGN_SAME_OWNER',
        message: 'Cannot reassign engagements to the same member',
      });
    }

    const openEngagements = await this.engagementRepository.find({
      where: {
        companyId: input.companyId,
        status: Not(EngagementStatus.COMPLETED),
      } as any,
    });

    const owned = openEngagements.filter(
      (e) =>
        ((e as any).companyMemberId ?? (e as any).ownerId) === memberId,
    );

    const reassigned: ReassignEngagementResult[] = [];
    const skipped: string[] = [];

    for (const engagement of owned) {
      try {
        const result = await this.reassignEngagement(engagement.id, {
          ...input,
          targetCompanyMemberId: target.id,
        });
        reassigned.push(result);
      } catch {
        skipped.push(engagement.id);
      }
    }

    return { memberId, reassigned, skipped };
  }

  private async assertActiveCompanyMember(
    memberId: string,
    companyId: string,
  ): Promise<{ id: string }> {
    if (!memberId) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'ENGAGEMENT_REASSIGN_TARGET_REQUIRED',
        message: 'A target company member id is required',
      });
    }

    const memberRepo = (this.engagementRepository.manager as any)?.getRepository?.(
      'CompanyMember',
    );
    if (!memberRepo) {
      throw new NotFoundException(`Company member ${memberId} not found`);
    }

    const member = await memberRepo.findOne({ where: { id: memberId } });
    if (!member) {
      throw new NotFoundException(`Company member ${memberId} not found`);
    }
    if ((member as any).companyId !== companyId) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'ENGAGEMENT_REASSIGN_CROSS_COMPANY',
        message: 'Target member must belong to the same company',
      });
    }
    if ((member as any).isActive === false || (member as any).status === 'inactive') {
      throw new BadRequestException({
        statusCode: 400,
        error: 'ENGAGEMENT_REASSIGN_TARGET_INACTIVE',
        message: 'Target member must be an active company member',
      });
    }

    return { id: (member as any).id };
  }

  private async recordAuditLog(
    engagementId: string,
    entry: Record<string, any>,
  ): Promise<void> {
    const auditRepo = (this.engagementRepository.manager as any)?.getRepository?.(
      'EngagementAuditLog',
    );
    if (!auditRepo) {
      return;
    }
    const record = auditRepo.create({ engagementId, ...entry });
    await auditRepo.save(record);
  }

  private async notifyRecruiterOfNewPointOfContact(
    engagement: Engagement,
    newOwnerId: string,
  ): Promise<void> {
    const recruiterId = (engagement as any).recruiterId;
    if (!recruiterId) {
      return;
    }
    const notificationRepo = (
      this.engagementRepository.manager as any
    )?.getRepository?.('Notification');
    if (!notificationRepo) {
      return;
    }
    const notification = notificationRepo.create({
      recipientId: recruiterId,
      type: 'engagement.point_of_contact_changed',
      engagementId: engagement.id,
      newPointOfContactId: newOwnerId,
      createdAt: new Date(),
    });
    await notificationRepo.save(notification);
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
    }

    const existing = Array.from(this.extensionRequests.values()).find(
      (req) =>
        req.engagementId === engagementId &&
        req.milestoneId === milestoneId &&
        req.status === 'pending',
    );
    if (existing) {
      throw new ConflictException({
        statusCode: 409,
        error: 'ENGAGEMENT_EXTENSION_ALREADY_PENDING',
        message: 'A pending extension request already exists',
      });
    }

    const request: ExtensionRequest = {
      id: `ext_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      engagementId,
      milestoneId,
      requestedBy: input.recruiterId,
      previousDate,
      newDate: newDate.toISOString(),
      reason: input.reason.trim(),
      status: 'pending',
      createdAt: new Date().toISOString(),
      decidedBy: null,
      decidedAt: null,
      decisionNote: null,
    };

    this.extensionRequests.set(request.id, request);
    return request;
  }

  async decideExtensionRequest(
    requestId: string,
    input: DecideExtensionRequestInput,
    decision: 'approved' | 'declined',
  ): Promise<ExtensionRequest> {
    const request = this.extensionRequests.get(requestId);
    if (!request) {
      throw new NotFoundException(`Extension request ${requestId} not found`);
    }
    if (request.status !== 'pending') {
      throw new ConflictException({
        statusCode: 409,
        error: 'ENGAGEMENT_EXTENSION_ALREADY_DECIDED',
        message: 'Extension request has already been decided',
      });
    }

    const engagement = await this.findOne(request.engagementId);
    if ((engagement as any).companyId !== input.companyId) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'ENGAGEMENT_EXTENSION_FORBIDDEN',
        message: 'Only the engagement company can decide on an extension',
      });
    }

    request.status = decision;
    request.decidedBy = input.companyId;
    request.decidedAt = new Date().toISOString();
    request.decisionNote = input.decisionNote ?? null;

    if (decision === 'approved') {
      if (request.milestoneId) {
        const milestone = await this.milestoneRepository.findOne({
          where: { id: request.milestoneId } as any,
        });
        if (milestone) {
          (milestone as any).dueDate = new Date(request.newDate);
          await this.milestoneRepository.save(milestone);
        }
      } else {
        (engagement as any).targetDate = new Date(request.newDate);
        await this.engagementRepository.save(engagement);
      }
    }

    return request;
  }

  async findOne(id: string): Promise<Engagement> {
    const engagement = await this.engagementRepository.findOne({
      where: { id },
    });
    if (!engagement) {
      throw new NotFoundException(`Engagement ${id} not found`);
    }
    return engagement;
  }

  private computeInviteExpiry(): Date {
    return new Date(Date.now() + 7 * DAY_MS);
  }

  private async computeRiskScore(
    engagement: Engagement,
  ): Promise<{ score: number; flagged: boolean }> {
    const score = 0;
    return { score, flagged: score > 70 };
  }
}
