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

export interface TopUpTransaction {
  engagementId: string;
  memo: string;
  shortfallAmount: number;
  token: string;
  unsignedXdr: string;
  idempotencyKey: string | null;
}

export interface TopUpReconciliationResult {
  engagementId: string;
  fundedAmount: number;
  shortfallAmount: number;
  fullyFunded: boolean;
  unmatchedOverpayment: number;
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
  private readonly topUpIdempotency = new Map<string, TopUpTransaction>();
  private readonly unmatchedPayments: Array<{
    engagementId: string;
    amount: number;
    memo: string;
    recordedAt: Date;
  }> = [];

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
   * Builds an unsigned Stellar transaction for topping up an underfunded
   * engagement's escrow. Idempotent via the supplied Idempotency-Key.
   */
  async createTopUpTransaction(
    engagementId: string,
    idempotencyKey?: string,
  ): Promise<TopUpTransaction> {
    if (idempotencyKey && this.topUpIdempotency.has(idempotencyKey)) {
      return this.topUpIdempotency.get(idempotencyKey)!;
    }

    const engagement = await this.findOne(engagementId);
    const shortfall = this.computeShortfall(engagement);

    if (shortfall <= 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'ENGAGEMENT_NOT_UNDERFUNDED',
        message: 'Engagement escrow is already fully funded',
      });
    }

    const memo = this.engagementMemo(engagement);
    const token = (engagement as any).token ?? 'XLM';
    const unsignedXdr = this.buildUnsignedTopUpXdr(
      engagementId,
      shortfall,
      token,
      memo,
    );

    const tx: TopUpTransaction = {
      engagementId,
      memo,
      shortfallAmount: shortfall,
      token,
      unsignedXdr,
      idempotencyKey: idempotencyKey ?? null,
    };

    if (idempotencyKey) {
      this.topUpIdempotency.set(idempotencyKey, tx);
    }

    return tx;
  }

  /**
   * Reconciles an incoming top-up payment against the engagement memo,
   * updates the funded amount, clears the shortfall flag and notifies the
   * recruiter once fully funded. Overpayments are recorded as unmatched.
   */
  async reconcileTopUpPayment(
    engagementId: string,
    amount: number,
    memo: string,
  ): Promise<TopUpReconciliationResult> {
    const engagement = await this.findOne(engagementId);
    const expectedMemo = this.engagementMemo(engagement);

    if (memo !== expectedMemo) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'ENGAGEMENT_MEMO_MISMATCH',
        message: 'Payment memo does not match the engagement memo',
      });
    }

    const shortfallBefore = this.computeShortfall(engagement);
    const applied = Math.min(amount, shortfallBefore);
    const overpayment = amount - applied;

    const fundedBefore = Number((engagement as any).fundedAmount ?? 0);
    (engagement as any).fundedAmount = fundedBefore + applied;

    if (overpayment > 0) {
      this.unmatchedPayments.push({
        engagementId,
        amount: overpayment,
        memo,
        recordedAt: new Date(),
      });
    }

    const shortfallAfter = this.computeShortfall(engagement);
    const fullyFunded = shortfallAfter <= 0;

    if (fullyFunded) {
      (engagement as any).shortfallFlag = false;
      await this.notifyRecruiterFullyFunded(engagement);
    }

    await this.engagementRepository.save(engagement);

    await this.emitWebhook('engagement.topped_up', {
      engagementId,
      amount: applied,
      fundedAmount: (engagement as any).fundedAmount,
      fullyFunded,
      overpayment,
    });

    return {
      engagementId,
      fundedAmount: (engagement as any).fundedAmount,
      shortfallAmount: shortfallAfter,
      fullyFunded,
      unmatchedOverpayment: overpayment,
    };
  }

  private computeShortfall(engagement: Engagement): number {
    const total = Number((engagement as any).amount ?? 0);
    const funded = Number((engagement as any).fundedAmount ?? 0);
    return Math.max(total - funded, 0);
  }

  private engagementMemo(engagement: Engagement): string {
    return (engagement as any).memo ?? `engagement:${engagement.id}`;
  }

  private buildUnsignedTopUpXdr(
    engagementId: string,
    amount: number,
    token: string,
    memo: string,
  ): string {
    const payload = {
      type: 'escrow_top_up',
      engagementId,
      amount,
      token,
      memo,
    };
    return Buffer.from(JSON.stringify(payload)).toString('base64');
  }

  private async notifyRecruiterFullyFunded(
    engagement: Engagement,
  ): Promise<void> {
    const recruiterId = (engagement as any).recruiterId;
    if (!recruiterId) {
      return;
    }
    await this.emitWebhook('engagement.recruiter_notified', {
      engagementId: engagement.id,
      recruiterId,
      reason: 'escrow_fully_funded',
    });
  }

  private async emitWebhook(
    event: string,
    payload: Record<string, any>,
  ): Promise<void> {
    // Webhook dispatch is handled by the webhook subsystem; this hook is the
    // integration point for emitting engagement lifecycle events.
    void event;
    void payload;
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
  ): Promi