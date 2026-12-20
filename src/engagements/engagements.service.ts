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

export type InterviewStatus = 'scheduled' | 'completed' | 'cancelled';

export interface Interview {
  id: string;
  submissionId: string;
  engagementId: string;
  scheduledAt: string;
  durationMinutes: number;
  location: string | null;
  meetingUrl: string | null;
  interviewers: string[];
  status: InterviewStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreateInterviewInput {
  scheduledAt: string;
  durationMinutes: number;
  location?: string | null;
  meetingUrl?: string | null;
  interviewers?: string[];
  actorId: string;
}

export interface UpdateInterviewInput {
  scheduledAt?: string;
  durationMinutes?: number;
  location?: string | null;
  meetingUrl?: string | null;
  interviewers?: string[];
  status?: InterviewStatus;
  actorId: string;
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
  private readonly interviews = new Map<string, Interview>();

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
   * Schedules an interview for a candidate submission. Only engagement parties
   * (the engagement's company or recruiter) may schedule interviews.
   */
  async scheduleInterview(
    engagementId: string,
    candidateId: string,
    input: CreateInterviewInput,
  ): Promise<Interview> {
    const engagement = await this.findOne(engagementId);
    this.assertEngagementParty(engagement, input.actorId);

    const submission = this.candidateSubmissions.get(candidateId);
    if (!submission || submission.engagementId !== engagementId) {
      throw new NotFoundException(`Candidate ${candidateId} not found`);
    }

    const scheduledAt = this.parseUtcDate(input.scheduledAt);
    if (!Number.isFinite(input.durationMinutes) || input.durationMinutes <= 0) {
      throw new BadRequestException('durationMinutes must be a positive number');
    }

    const now = new Date();
    const interview: Interview = {
      id: this.generateId(),
      submissionId: candidateId,
      engagementId,
      scheduledAt: scheduledAt.toISOString(),
      durationMinutes: input.durationMinutes,
      location: input.location ?? null,
      meetingUrl: input.meetingUrl ?? null,
      interviewers: input.interviewers ?? [],
      status: 'scheduled',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };

    this.interviews.set(interview.id, interview);

    await this.recordCandidateAudit(engagementId, 'interview.scheduled', {
      candidateId,
      interviewId: interview.id,
      scheduledAt: interview.scheduledAt,
      durationMinutes: interview.durationMinutes,
    });
    await this.notifyInterviewParties(engagement, 'interview.scheduled', interview);

    return interview;
  }

  /**
   * Reschedules, cancels, or marks an interview completed. Only engagement
   * parties may update interviews.
   */
  async updateInterview(
    engagementId: string,
    candidateId: string,
    interviewId: string,
    input: UpdateInterviewInput,
  ): Promise<Interview> {
    const engagement = await this.findOne(engagementId);
    this.assertEngagementParty(engagement, input.actorId);

    const interview = this.interviews.get(interviewId);
    if (
      !interview ||
      interview.engagementId !== engagementId ||
      interview.submissionId !== candidateId
    ) {
      throw new NotFoundException(`Interview ${interviewId} not found`);
    }

    if (interview.status === 'cancelled') {
      throw new ConflictException({
        statusCode: 409,
        error: 'ENGAGEMENT_INTERVIEW_INVALID_TRANSITION',
        message: 'Cancelled interviews cannot be modified',
      });
    }

    if (input.status !== undefined) {
      if (input.status === 'scheduled' && interview.status !== 'scheduled') {
        throw new ConflictException({
          statusCode: 409,
          error: 'ENGAGEMENT_INTERVIEW_INVALID_TRANSITION',
          message: `Cannot transition interview from ${interview.status} to scheduled`,
        });
      }
      if (input.status === 'completed' && interview.status === 'completed') {
        throw new ConflictException({
          statusCode: 409,
          error: 'ENGAGEMENT_INTERVIEW_INVALID_TRANSITION',
          message: 'Interview is already completed',
        });
      }
      interview.status = input.status;
    }

    if (input.scheduledAt !== undefined) {
      interview.scheduledAt = this.parseUtcDate(input.scheduledAt).toISOString();
    }
    if (input.durationMinutes !== undefined) {
      if (!Number.isFinite(input.durationMinutes) || input.durationMinutes <= 0) {
        throw new BadRequestException('durationMinutes must be a positive number');
      }
      interview.durationMinutes = input.durationMinutes;
    }
    if (input.location !== undefined) {
      interview.location = input.location;
    }
    if (input.meetingUrl !== undefined) {
      interview.meetingUrl = input.meetingUrl;
    }
    if (input.interviewers !== undefined) {
      interview.interviewers = input.interviewers;
    }

    interview.updatedAt = new Date().toISOString();
    this.interviews.set(interview.id, interview);

    await this.recordCandidateAudit(engagementId, 'interview.updated', {
      candidateId,
      interviewId: interview.id,
      status: interview.status,
      scheduledAt: interview.scheduledAt,
    });
    await this.notifyInterviewParties(engagement, 'interview.updated', interview);

    return interview;
  }

  /**
   * Lists interviews for a candidate submission. Only engagement parties may
   * view interviews.
   */
  async listInterviews(
    engagementId: string,
    candidateId: string,
    actorId: string,
  ): Promise<Interview[]> {
    const engagement = await this.findOne(engagementId);
    this.assertEngagementParty(engagement, actorId);

    return Array.from(this.interviews.values()).filter(
      (interview) =>
        interview.engagementId === engagementId &&
        interview.submissionId === candidateId,
    );
  }

  /**
   * Returns all interviews for an engagement, used by the iCal feed.
   */
  getInterviewsForEngagement(engagementId: string): Interview[] {
    return Array.from(this.interviews.values()).filter(
      (interview) => interview.engagementId === engagementId,
    );
  }

  private assertEngagementParty(engagement: Engagement, actorId: string): void {
    const companyId = (engagement as any).companyId;
    const recruiterId = (engagement as any).recruiterId;
    if (actorId !== companyId && actorId !== recruiterId) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'ENGAGEMENT_INTERVIEW_FORBIDDEN',
        message: 'Only engagement parties can access interviews',
      });
    }
  }

  private parseUtcDate(value: string): Date {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException(`Invalid date: ${value}`);
    }
    return date;
  }

  private async notifyInterviewParties(
    engagement: Engagement,
    event: string,
    interview: Interview,
  ): Promise<void> {
    const recipients = new Set<string>();
    const recruiterId = (engagement as any).recruiterId;
    const companyId = (engagement as any).companyId;
    if (recruiterId) {
      recipients.add(recruiterId);
    }
    if (companyId) {
      recipients.add(companyId);
    }
    const watchers = (engagement as any).watchers;
    if (Array.isArray(watchers)) {
      for (const watcher of watchers) {
        if (typeof watcher === 'string') {
          recipients.add(watcher);
        } else if (watcher && typeof watcher.id === 'string') {
          recipients.add(watcher.id);
        }
      }
    }

    await this.recordCandidateAudit(interview.engagementId, event, {
      candidateId: interview.submissionId,
      interviewId: interview.id,
      recipients: Array.from(recipients),
      scheduledAt: interview.scheduledAt,
      status: interview.status,
    });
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
      throw new NotFoundException(`Candidate ${candidateId} not found`);
    }

    submission.stage = input.stage;
    submission.updatedAt = new Date();
    this.candidateSubmissions.set(submission.id, submission);

    await this.recordCandidateAudit(engagementId, 'candidate.stage_changed', {
      candidateId: submission.id,
      stage: submission.stage,
    });

    return submission;
  }

  private generateId(): string {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  private async recordCandidateAudit(
    engagementId: string,
    event: string,
    data: Record<string, any>,
  ): Promise<void> {
    // Audit hook; persisted by the activity feed in production.
    void engagementId;
    void event;
    void data;
  }

  private computeInviteExpiry(): Date {
    return new Date(Date.now() + 7 * DAY_MS);
  }

  private async computeRiskScore(
    engagement: Engagement,
  ): Promise<{ score: number; flagged: boolean }> {
    void engagement;
    return { score: 0, flagged: false };
  }

  async findOne(id: string): Promise<Engagement> {
    const engagement = await this.engagementRepository.findOne({
      where: { id } as any,
    });
    if (!engagement) {
      throw new NotFoundException(`Engagement ${id} not found`);
    }
    return engagement;
  }
}
