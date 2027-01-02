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

export interface DefaultEngagementTerms {
  feePercentage: number;
  milestoneSplit: EngagementProposalMilestone[];
  retentionDays: number;
  currency: string;
}

export type DefaultTermsField =
  | 'feePercentage'
  | 'milestoneSplit'
  | 'retentionDays'
  | 'currency';

export interface DefaultTermsActor {
  id: string;
  role: string;
}

const EXCLUSIVITY_NOTICE_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

const DEFAULT_TERMS_ROLES = ['owner', 'admin'];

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

/**
 * Merges company-level default engagement terms with explicit request values.
 * Explicit values always win; omitted fields fall back to the defaults.
 */
export function mergeEngagementDefaults(
  defaults: Partial<DefaultEngagementTerms> | null | undefined,
  request: Partial<DefaultEngagementTerms> | null | undefined,
): { values: Partial<DefaultEngagementTerms>; appliedDefaults: DefaultTermsField[] } {
  const values: Partial<DefaultEngagementTerms> = {};
  const appliedDefaults: DefaultTermsField[] = [];
  const fields: DefaultTermsField[] = [
    'feePercentage',
    'milestoneSplit',
    'retentionDays',
    'currency',
  ];

  for (const field of fields) {
    const explicit = request?.[field];
    if (explicit !== undefined && explicit !== null) {
      (values as any)[field] = explicit;
      continue;
    }
    const fallback = defaults?.[field];
    if (fallback !== undefined && fallback !== null) {
      (values as any)[field] = fallback;
      appliedDefaults.push(field);
    }
  }

  return { values, appliedDefaults };
}

@Injectable()
export class EngagementsService {
  private readonly candidateSubmissions = new Map<string, CandidateSubmission>();
  private readonly interviews = new Map<string, Interview>();
  private readonly topUpIdempotency = new Map<string, TopUpTransaction>();
  private readonly companyDefaultTerms = new Map<string, DefaultEngagementTerms>();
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

  async getDefaultTerms(companyId: string): Promise<DefaultEngagementTerms | null> {
    return this.companyDefaultTerms.get(companyId) ?? null;
  }

  async setDefaultTerms(
    companyId: string,
    terms: Partial<DefaultEngagementTerms>,
    actor?: DefaultTermsActor,
  ): Promise<DefaultEngagementTerms> {
    if (actor && !DEFAULT_TERMS_ROLES.includes(actor.role)) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'DEFAULT_TERMS_FORBIDDEN',
        message: 'Only company owners and admins can change default terms',
      });
    }

    const existing = this.companyDefaultTerms.get(companyId);
    const merged: DefaultEngagementTerms = {
      feePercentage: terms.feePercentage ?? existing?.feePercentage ?? 0,
      milestoneSplit: terms.milestoneSplit ?? existing?.milestoneSplit ?? [],
      retentionDays: terms.retentionDays ?? existing?.retentionDays ?? 0,
      currency: terms.currency ?? existing?.currency ?? 'USD',
    };

    this.companyDefaultTerms.set(companyId, merged);
    return merged;
  }

  async create(createEngagementDto: CreateEngagementDto): Promise<Engagement> {
    await this.assertNoActiveExclusivity(createEngagementDto);

    const companyId = (createEngagementDto as any).companyId;
    const defaults = companyId
      ? this.companyDefaultTerms.get(companyId)
      : undefined;
    const { values, appliedDefaults } = mergeEngagementDefaults(
      defaults,
      createEngagementDto as any,
    );

    const engagement = this.engagementRepository.create({
      ...createEngagementDto,
      ...values,
      status: EngagementStatus.DRAFT,
      inviteExpiresAt: this.computeInviteExpiry(),
    });

    (engagement as any).appliedDefaults = appliedDefaults;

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
      me

/* … truncated 5045 chars — edit only what you need near the top … */
