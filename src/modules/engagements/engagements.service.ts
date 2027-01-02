import {
  Injectable, NotFoundException, ConflictException, BadRequestException, Logger, ForbiddenException, Optional, GoneException,
} from '@nestjs/common';
import { User, EngagementStatus, MilestoneKind, MilestoneStatus, NotificationType, UserRole } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StellarService } from '../../common/stellar/stellar.service';
import { CreateEngagementDto } from './dto/create-engagement.dto';
import { EngagementSummaryDto } from './dto/engagement-summary.dto';
import { NotificationsService } from '../notifications/notifications.service';
import { AuditLogService } from './audit-log.service';
import { resolveProofRequirements } from '../milestones/proof-requirements';
import { cursorPage } from '../../common/pagination/cursor-pagination';
import { ExchangeRateService } from '../../common/exchange-rates/exchange-rate.service';
import { DistributedLockService } from '../../common/locks/distributed-lock.service';

/** Default lifetime of a public listing before it expires (#623). */
const DEFAULT_LISTING_EXPIRY_DAYS = 30;
const LISTING_EXPIRY_LOCK_KEY = 'listings:expiry-sweep';
const LISTING_EXPIRY_LOCK_TTL_MS = 5 * 60 * 1000;
=======

const ENGAGEMENT_SORTABLE_FIELDS: Record<string, string> = {
  createdAt: 'createdAt',
  updatedAt: 'updatedAt',
  status: 'status',
  jobTitle: 'jobTitle',
  totalAmount: 'totalAmount',
};

// Statuses in which a role is still unfilled, so a passed targetStartDate makes it overdue (#470).
const OPEN_ROLE_STATUSES: EngagementStatus[] = ['PENDING_ACCEPTANCE', 'ACTIVE', 'REPLACEMENT_REQUESTED'];

/** True when the hiring deadline has passed and no candidate has been placed yet (#470). */
function isEngagementOverdue(engagement: any, now = new Date()): boolean {
  if (!engagement.targetStartDate || engagement.placedAt) return false;
  if (!OPEN_ROLE_STATUSES.includes(engagement.status)) return false;
  return new Date(engagement.targetStartDate).getTime() < now.getTime();
}

/**
 * True when the company identity of a confidential engagement (#569) must be hidden.
 * The company is revealed only once the invited recruiter has accepted the NDA.
 */
function isCompanyMasked(engagement: any): boolean {
  return Boolean(engagement?.confidential) && !engagement?.ndaAccepted;
}

/** Masks company-identifying fields on an engagement payload for confidential engagements (#569). */
function maskCompanyFields(engagement: any): any {
  if (!isCompanyMasked(engagement)) return engagement;
  return {
    ...engagement,
    companyName: null,
    companyLogo: null,
    companyWebsite: null,
    company: engagement.company
      ? { ...engagement.company, name: null, logo: null, website: null }
      : engagement.company,
  };
}

@Injectable()
export class EngagementsService {
  private readonly logger = new Logger(EngagementsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stellar: StellarService,
    private readonly notifications: NotificationsService,
    private readonly auditLog: AuditLogService,
    @Optional() private readonly locks?: DistributedLockService,
  ) {}

  /** Default expiry for a newly created listing (#623). */
  private defaultListingExpiry(): Date {
    const days = Number(process.env.LISTING_EXPIRY_DAYS) || DEFAULT_LISTING_EXPIRY_DAYS;
    return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  }

  /** True when the listing has passed its expiry date (#623). */
  private isListingExpired(engagement: { expiresAt?: Date | string | null; status?: EngagementStatus }, now = new Date()): boolean {
    if (engagement.status === EngagementStatus.EXPIRED) return true;
    if (!engagement.expiresAt) return false;
    return new Date(engagement.expiresAt).getTime() <= now.getTime();
  }

  /** Rejects applications to a listing that has expired (#623). */
  private assertListingNotExpired(engagement: { expiresAt?: Date | string | null; status?: EngagementStatus }): void {
    if (this.isListingExpired(engagement)) {
      throw new GoneException('This listing has expired and is no longer accepting applications');
    }
  }
=======

  // ----------------------------------------------------------
  // CREATE — validates, checks balance, submits on-chain, persists
  // ----------------------------------------------------------

  async create(user: User, dto: CreateEngagementDto) {
    const { mergedData, templateVersion, milestoneData } = await this.prepareEngagement(user, dto);

    // Increment template usage stats (#265)
    if (dto.templateId) {
      await this.prisma.engagementTemplate.update({
        where: { id: dto.templateId },
        data: { usageCount: { increment: 1 }, lastUsedAt: new Date() },
      });
    }

    // Risk scoring (#614)
    const riskSignals: string[] = [];
    let riskScore = 0;
    const total = BigInt(mergedData.totalAmount);
    if (total >= 5_000_0000000n) { riskScore += 40; riskSignals.push('HIGH_AMOUNT'); }
    else if (total >= 1_000_0000000n) { riskScore += 20; riskSignals.push('MEDIUM_AMOUNT'); }
    if (!mergedData.jobDescription) { riskScore += 10; riskSignals.push('MISSING_JOB_DESCRIPTION'); }
    if (!mergedData.arbiterAddress) { riskScore += 10; riskSignals.push('MISSING_ARBITER'); }
    const recruiterHistory = await this.prisma.engagement.count({ where: { recruiterAddress: mergedData.recruiterAddress, status: 'COMPLETED' } });
    if (recruiterHistory === 0) { riskScore += 20; riskSignals.push('NEW_RECRUITER'); }
    const thresholdCfg = await this.prisma.systemConfig.findUnique({ where: { key: 'ENGAGEMENT_RISK_REVIEW_THRESHOLD' } });
    const threshold = thresholdCfg ? Number(thresholdCfg.value) : 50;
    const initialStatus = (Number.isFinite(threshold) && riskScore >= threshold) ? 'PENDING_REVIEW' : 'PENDING_ACCEPTANCE';

    // Persist engagement — on-chain submission happens on recruiter accept
    const engagement = await this.prisma.engagement.create({
      data: {
        id: mergedData.engagementId,
        companyAddress: mergedData.companyAddress,
        recruiterAddress: mergedData.recruiterAddress,
        arbiterAddress: mergedData.arbiterAddress,
        tokenAddress: mergedData.tokenAddress,
        totalAmount: BigInt(mergedData.totalAmount),
        jobTitle: mergedData.jobTitle,
        jobDescription: mergedData.jobDescription,
        salaryRange: mergedData.salaryRange,
        location: mergedData.location,
        customFields: mergedData.customFields ?? undefined,
        targetStartDate: mergedData.targetStartDate ? new Date(mergedData.targetStartDate) : null,
        status: 'PENDING_ACCEPTANCE',
        expiresAt: this.defaultListingExpiry(),
        templateVersionId: templateVersion?.id,
        sequentialMilestones: mergedData.sequentialMilestones ?? false,
        confidential: mergedData.confidential ?? false,
        milestones: { create: milestoneData },
      } as any,
      include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
    });

    this.logger.log(`Engagement invite created (${initialStatus}): ${engagement.id}`);

    await this.notifications.notifyUser(
      mergedData.recruiterAddress,
      'ENGAGEMENT_CREATED',
      `New engagement invite: ${mergedData.jobTitle}`,
      `You have a new engagement invite for "${mergedData.jobTitle}". Please accept or decline.`,
      { engagementId: engagement.id },
    );

    return this.serialize(engagement);
  }

  // ----------------------------------------------------------
  // FEE PREVIEW (#375) — cost breakdown without creating anything
  // ----------------------------------------------------------

  /**
   * Runs the same validation as `create` and returns what the engagement will
   * cost: the escrowed amount and platform fee per milestone (token stroops,
   * using the company's plan fee rate) plus the Stellar network fees (XLM
   * stroops, from the same estimate as `GET /stellar/fee-estimate`).
   */
  async preview(user: User, dto: CreateEngagementDto) {
    const { mergedData, milestoneData } = await this.prepareEngagement(user, dto);

    const company = await this.prisma.user.findUnique({
      where: { id: user.id },
      select: { plan: { select: { id: true, platformFeeBps: true } } },
    });
    const platformFeeBps = company?.plan?.platformFeeBps ?? 0;
    const { sorobanFee } = await this.stellar.getFeeEstimate();
    const networkFee = BigInt(sorobanFee);

    const totalAmount = BigInt(mergedData.totalAmount);
    const amounts = this.splitByPercent(totalAmount, milestoneData.map((m) => m.paymentPercent));
    const platformFees = this.splitByPercent(
      (totalAmount * BigInt(platformFeeBps)) / 10_000n,
      milestoneData.map((m) => m.paymentPercent),
    );

    // One contract call funds the escrow; each milestone is released by its own call.
    const milestones = milestoneData.map((m, i) => ({
      milestoneIndex: m.milestoneIndex,
      name: m.name,
      kind: m.kind,
      paymentPercent: m.paymentPercent,
      amount: amounts[i].toString(),
      platformFee: platformFees[i].toString(),
      total: (amounts[i] + platformFees[i]).toString(),
      networkFee: networkFee.toString(),
    }));
    const platformFee = platformFees.reduce((acc, f) => acc + f, 0n);
    const networkFeeTotal = networkFee * BigInt(milestoneData.length + 1);

    return {
      tokenAddress: mergedData.tokenAddress,
      plan: company?.plan?.id ?? null,
      platformFeeBps,
      totalAmount: totalAmount.toString(),
      platformFee: platformFee.toString(),
      totalCost: (totalAmount + platformFee).toString(),
      networkFee: {
        asset: 'XLM',
        fundingFee: networkFee.toString(),
        perMilestoneReleaseFee: networkFee.toString(),
        total: networkFeeTotal.toString(),
      },
      milestones,
    };
  }

  /** Split `total` by percentages; the last share absorbs rounding so the parts sum to `total`. */
  private splitByPercent(total: bigint, percents: number[]): bigint[] {
    let allocated = 0n;
    return percents.map((percent, i) => {
      if (i === percents.length - 1) return total - allocated;
      const share = (total * BigInt(percent)) / 100n;
      allocated += share;
      return share;
    });
  }

  /**
   * Validation shared by `create` and `preview`: plan limits, token allow-list,
   * custom fields, template merge and milestone checks. Has no side effects.
   */
  private async prepareEngagement(user: User, dto: CreateEngagementDto) {
    const existing = await this.prisma.engagement.findUnique({
      where: { id: dto.engagementId },
    });
    if (existing) {
      throw new ConflictException(`Engagement ${dto.engagementId} already exists`);
    }

    // Validate token is allowed
    if (!this.stellar.isTokenAllowed(dto.tokenAddress)) {
      throw new BadRequestException(`Token ${dto.tokenAddress} is not allowed`);
    }

    // Load template if provided — pin to the specific version that is current as of
    // now, so this engagement keeps referencing that exact snapshot even if the
    // template is edited (and gains new versions) afterwards.
    let templateVersion: any = null;
    if (dto.templateId) {
      const template = await this.prisma.engagementTemplate.findUnique({
        where: { id: dto.templateId },
      });
      if (!template) throw new NotFoundException(`Template ${dto.templateId} not found`);
      if (template.companyId !== user.id) throw new ForbiddenException('Not authorized to use this template');

      templateVersion = await this.prisma.engagementTemplateVersion.findUnique({
        where: { templateId_version: { templateId: template.id, version: template.currentVersion } },
      });
    }

    // Merge template version and dto (dto overrides template)
    const mergedData = {
      ...dto,
      jobTitle: dto.jobTitle ?? templateVersion?.jobTitle,
      jobDescription: dto.jobDescription ?? templateVersion?.jobDescription,
      salaryRange: dto.salaryRange ?? templateVersion?.salaryRange,
      location: dto.location ?? templateVersion?.location,
      targetStartDate: dto.targetStartDate,
      milestones: dto.milestones ?? templateVersion?.milestoneConfig?.milestones,
      retentionDays: dto.retentionDays ?? templateVersion?.milestoneConfig?.retentionDays,
      sequentialMilestones: dto.sequentialMilestones ?? false,
      confidential: dto.confidential ?? false,
    };

    // Validate required fields after merge
    if (!mergedData.jobTitle) throw new BadRequestException('jobTitle is required (either provide it or use a template)');
    if (!mergedData.milestones) throw new BadRequestException('milestones are required (either provide them or use a template)');

    // Validate milestone sum still (since we merged)
    const sum = mergedData.milestones.reduce((acc: number, m: any) => acc + (m.paymentPercent || 0), 0);
    if (sum !== 100) throw new BadRequestException('Milestone paymentPercent values must sum to exactly 100');

    // Build milestone data (no on-chain data yet — deferred until recruiter accepts)
    let retentionIdx = 0;
    const milestoneData = mergedData.milestones.map((m: any, index: number) => {
      const isRetention = m.kind === 'RETENTION';
      const retentionDays = isRetention ? (mergedData.retentionDays?.[retentionIdx++] ?? null) : null;

      return {
        milestoneIndex: index,
        name: m.name,
        kind: m.kind as MilestoneKind,
        paymentPercent: m.paymentPercent,
        retentionDays,
        status: isRetention ? MilestoneStatus.LOCKED : MilestoneStatus.PENDING,
        proofRequirements: resolveProofRequirements(m, templateVersion?.milestoneConfig),
      };
    });

    // Check optional cost center & compute non-blocking budget warning (#547)
    const warnings: string[] = [];
    if (dto.costCenterId) {
      const center = await this.prisma.costCenter.findFirst({
        where: { id: dto.costCenterId, companyId: user.id },
      });
      if (!center) {
        throw new NotFoundException(`Cost center ${dto.costCenterId} not found for this company`);
      }
      const agg = await this.prisma.engagement.aggregate({
        where: { costCenterId: dto.costCenterId, archivedAt: null },
        _sum: { totalAmount: true },
      });
      const projected = (agg._sum.totalAmount ?? 0n) + BigInt(mergedData.totalAmount);
      if (projected > center.budget) {
        const msg = `Cost center ${center.code} (${center.name}) budget exceeded: projected ${projected.toString()} > budget ${center.budget.toString()}`;
        this.logger.warn(msg);
        warnings.push(msg);
      }
    }

    // Persist engagement as PENDING_ACCEPTANCE — on-chain submission happens on recruiter accept
    const engagement = await this.prisma.engagement.create({
      data: {
        id: mergedData.engagementId,
        companyAddress: mergedData.companyAddress,
        recruiterAddress: mergedData.recruiterAddress,
        arbiterAddress: mergedData.arbiterAddress,
        companyId: user.id,
        tokenAddress: mergedData.tokenAddress,
        totalAmount: BigInt(mergedData.totalAmount),
        jobTitle: mergedData.jobTitle,
        jobDescription: mergedData.jobDescription,
        salaryRange: mergedData.salaryRange,
        location: mergedData.location,
        status: EngagementStatus.PENDING_ACCEPTANCE,
        expiresAt: this.defaultListingExpiry(),
        templateVersionId: templateVersion?.id,
        costCenterId: dto.costCenterId ?? null,
        sequentialMilestones: mergedData.sequentialMilestones ?? false,
        confidential: mergedData.confidential ?? false,
        milestones: { create: milestoneData },
      },
      include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
    });

    this.logger.log(`Engagement invite created (PENDING_ACCEPTANCE): ${engagement.id}`);

    await this.notifications.notifyUser(
      mergedData.recruiterAddress,
      NotificationType.ENGAGEMENT_CREATED,
      `New engagement invite: ${mergedData.jobTitle}`,
      `You have a new engagement invite for "${mergedData.jobTitle}". Please accept or decline.`,
      { engagementId: engagement.id },
    );

    const serialized = this.serialize(engagement);
    return warnings.length > 0 ? { ...serialized, warnings } : serialized;
  }

  // ----------------------------------------------------------
  // RECRUITER INVITE ACCEPT / DECLINE (#250)
  // ----------------------------------------------------------

  async listPendingInvites(
    recruiterStellarAddress: string,
    page = 1,
    limit = 20,
    cursor?: string,
  ) {
    const where = {
      recruiterAddress: recruiterStellarAddress,
      status: EngagementStatus.PENDING_ACCEPTANCE,
    };

    if (cursor) {
      const engagements = await this.prisma.engagement.findMany({
        where,
        include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
        orderBy: { createdAt: 'desc' },
        cursor: { id: cursor },
        skip: 1,
        take: limit + 1,
      });
      const pageResult = cursorPage(engagements, limit);
      return {
        data: pageResult.data.map((e) => this.serialize(e)),
        meta: { limit, nextCursor: pageResult.nextCursor },
      };
    }

    const [engagements, total] = await this.prisma.$transaction([
      this.prisma.engagement.findMany({
        where,
        include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.engagement.count({ where }),
    ]);

    return {
      data: engagements.map((e) => this.serialize(e)),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * Records the invited recruiter's acceptance of the NDA for a confidential engagement (#569).
   * Once accepted, the company identity is revealed in subsequent responses.
   */
  async acceptNda(engagementId: string, user: User) {
    const engagement = await this.prisma.engagement.findUnique({
      where: { id: engagementId },
    });

    if (!engagement) throw new NotFoundException(`Engagement ${engagementId} not found`);
    if (engagement.recruiterAddress !== user.stellarAddress) {
      throw new ForbiddenException('You are not the invited recruiter for this engagement');
    }
    if (!engagement.confidential) {
      throw new BadRequestException('Engagement is not confidential');
    }
    if (engagement.ndaAccepted) {
      throw new ConflictException('NDA has already been accepted for this engagement');
    }

    const updated = await this.prisma.engagement.update({
      where: { id: engagementId },
      data: { ndaAccepted: true, ndaAcceptedAt: new Date() },
      include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
    });

    this.logger.log(`NDA accepted for engagement ${engagementId} by recruiter ${user.stellarAddress}`);

    return this.serialize(updated);
  }

  async acceptInvite(engagementId: string, user: User) {
    const engagement = await this.prisma.engagement.findUnique({
      where: { id: engagementId },
      include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
    });

    if (!engagement) throw new NotFoundException(`Engagement ${engagementId} not found`);
    if (engagement.recruiterAddress !== user.stellarAddress) {
      throw new ForbiddenException('You are not the invited recruiter for this engagement');
    }
    if (engagement.status !== EngagementStatus.PENDING_ACCEPTANCE) {
      throw new ConflictException(`Engagement is not pending acceptance (current status: ${engagement.status})`);
    }
    this.assertListingNotExpired(engagement);

    // Check company balance and submit on-chain now that recruiter has accepted
    const { sufficient, balance } = await this.stellar.checkTokenBalance(
      engagement.companyAddress,
      engagement.tokenAddress,
      engagement.totalAmount,
    );
    if (!sufficient) {
      throw new BadRequestException(
        `Insufficient company token balance. Required: ${engagement.totalAmount.toString()} stroops, available: ${balance.toString()}`,
      );
    }

    const retentionMilestones = engagement.milestones.filter((m) => m.kind === MilestoneKind.RETENTION);
    const { txHash, ledger: createdLedger } = await this.stellar.submitCreateEngagement({
      engagementId: engagement.id,
      companyAddress: engagement.companyAddress,
      recruiterAddress: engagement.recruiterAddress,
      arbiterAddress: engagement.arbiterAddress,
      tokenAddress: engagement.tokenAddress,
      totalAmount: engagement.totalAmount.toString(),
      milestones: engagement.milestones.map((m) => ({
        name: m.name,
        paymentPercent: m.paymentPercent,
        kind: m.kind,
        retentionDays: m.kind === MilestoneKind.RETENTION
          ? retentionMilestones.indexOf(m) >= 0 && m.retentionDays != null
            ? m.retentionDays
            : undefined
          : undefined,
      })),
    });

    const currentLedger = await this.stellar.getLatestLedger();

    // 3. Build milestone data with unlock estimates for retention milestones
    let retentionIdx = 0;
    const milestoneUpdates = engagement.milestones
      .filter((m) => m.kind === MilestoneKind.RETENTION && m.retentionDays)
      .map((m) => {
        const retentionDays = m.retentionDays!;
        const validAfterLedger = createdLedger + retentionDays * 17_280;
        const unlockEstimatedAt = this.stellar.ledgerToDateTime(validAfterLedger, currentLedger);
        return { m, validAfterLedger, unlockEstimatedAt };
      });

    // 4. Persist on-chain data and retention schedules atomically
    const refreshedEngagement = await this.prisma.$transaction(async (tx) => {
      await tx.engagement.update({
        where: { id: engagementId },
        data: {
          txHash,
          createdLedger,
          status: EngagementStatus.ACTIVE,
        },
      });

      for (const { m, validAfterLedger, unlockEstimatedAt } of milestoneUpdates) {
        await tx.milestone.update({
          where: { id: m.id },
          data: { validAfterLedger, unlockEstimatedAt },
        });
        await tx.retentionSchedule.create({
          data: {
            engagementId,
            milestoneIndex: m.milestoneIndex,
            validAfterLedger,
            unlockAt: unlockEstimatedAt,
            notifyAt: new Date(unlockEstimatedAt.getTime() - 3 * 24 * 60 * 60 * 1000),
          },
        });
      }

      return tx.engagement.findUnique({
        where: { id: engagementId },
        include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
      });
    });

    this.logger.log(`Engagement ${engagementId} accepted by recruiter, on-chain tx: ${txHash}`);

    await Promise.allSettled([
      this.notifications.notifyUser(
        engagement.companyAddress,
        NotificationType.ENGAGEMENT_CREATED,
        `Engagement accepted: ${engagement.jobTitle}`,
        `The recruiter has accepted the engagement "${engagement.jobTitle}" (${engagementId}). On-chain funding is in progress.`,
        { engagementId, txHash },
      ),
    ]);

    return this.serialize(refreshedEngagement!);
  }

  async declineInvite(engagementId: string, user: User) {
    const engagement = await this.prisma.engagement.findUnique({
      where: { id: engagementId },
    });

    if (!engagement) throw new NotFoundException(`Engagement ${engagementId} not found`);
    if (engagement.recruiterAddress !== user.stellarAddress) {
      throw new ForbiddenException('You are not the invited recruiter for this engagement');
    }
    if (engagement.status !== EngagementStatus.PENDING_ACCEPTANCE) {
      throw new ConflictException(`Engagement is not pending acceptance (current status: ${engagement.status})`);
    }

    const updated = await this.prisma.engagement.update({
      where: { id: engagementId },
      data: { status: EngagementStatus.CANCELLED },
      include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
    });

    this.logger.log(`Engagement ${engagementId} declined by recruiter — cancelled without on-chain submission`);

    await this.notifications.notifyUser(
      engagement.companyAddress,
      NotificationType.ENGAGEMENT_CANCELLED,
      `Engagement declined: ${engagement.jobTitle}`,
      `The recruiter has declined the engagement invite for "${engagement.jobTitle}" (${engagementId}).`,
      { engagementId },
    );

    return this.serialize(updated);
  }

  // ----------------------------------------------------------
  // READ
  // ----------------------------------------------------------

  async findAll(filters: {
    companyAddress?: string;
    recruiterAddress?: string;
    status?: string;       // single value or comma-separated list
    search?: string;       // partial case-insensitive match on jobTitle
    createdFrom?: string;  // ISO date string
    createdTo?: string;    // ISO date string
    tags?: string;         // comma-separated tag values — matches any engagement that has ALL listed tags
    page?: number;
    limit?: number;
    cursor?: string;
    sortBy?: string;       // one of ENGAGEMENT_SORTABLE_FIELDS
    sortOrder?: string;    // 'asc' | 'desc'
    includeArchived?: boolean;
    overdue?: boolean | string; // true → only engagements past their targetStartDate (#470)
    costCenterId?: string;
    includeExpired?: boolean; // #623 — expired listings are excluded from search by default
  }) {
    const {
      companyAddress, recruiterAddress, status, search, createdFrom, createdTo, tags,
      page = 1, limit = 20, cursor, sortBy, sortOrder, includeArchived, overdue, costCenterId,
      includeExpired,
    } = filters;

    const where: any = {};
    if (companyAddress) where.companyAddress = companyAddress;
    if (recruiterAddress) where.recruiterAddress = recruiterAddress;
    if (costCenterId) where.costCenterId = costCenterId;

    // #623 — expired listings are excluded from search unless explicitly requested
    if (!includeExpired) {
      where.AND = [
        ...(where.AND ?? []),
        { status: { not: EngagementStatus.EXPIRED } },
        { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      ];
    }

    if (!includeArchived) {
      where.archivedAt = null;
    }

    if (status) {
      const statuses = status.split(',').map((s) => s.trim()) as EngagementStatus[];
      where.status = statuses.length === 1 ? statuses[0] : { in: statuses };
    }

    if (search) {
      where.jobTitle = { contains: search, mode: 'insensitive' };
    }

    if (createdFrom || createdTo) {
      where.createdAt = {};
      if (createdFrom) where.createdAt.gte = new Date(createdFrom);
      if (createdTo) where.createdAt.lte = new Date(createdTo);
    }

    // tags filter: matches any engagement that contains ALL of the requested tags
    if (tags) {
      const tagList = tags.split(',').map((t) => t.trim()).filter(Boolean);
      if (tagList.length > 0) {
        where.tags = { hasEvery: tagList };
      }
    }

    // overdue filter (#470): deadline passed, nobody placed, role still open
    if (overdue === true || overdue === 'true') {
      where.AND = [
        { targetStartDate: { lt: new Date() } },
        { placedAt: null },
        { status: { in: OPEN_ROLE_STATUSES } },
      ];
    }

    let orderBy: Record<string, 'asc' | 'desc'> = { createdAt: 'desc' };
    if (sortBy !== undefined) {
      const field = ENGAGEMENT_SORTABLE_FIELDS[sortBy];
      if (!field) {
        throw new BadRequestException(
          `Invalid sortBy value '${sortBy}'. Allowed values: ${Object.keys(ENGAGEMENT_SORTABLE_FIELDS).join(', ')}`,
        );
      }
      if (sortOrder !== undefined && sortOrder !== 'asc' && sortOrder !== 'desc') {
        throw new BadRequestException(`Invalid sortOrder value '${sortOrder}'. Allowed values: asc, desc`);
      }
      orderBy = { [field]: sortOrder === 'asc' ? 'asc' : 'desc' };
    }

    if (cursor) {
      const engagements = await this.prisma.engagement.findMany({
        where,
        include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
        orderBy,
        cursor: { id: cursor },
        skip: 1,
        take: limit + 1,
      });
      const pageResult = cursorPage(engagements, limit);
      return {
        data: pageResult.data.map((e) => this.serialize(e)),
        meta: { limit, nextCursor: pageResult.nextCursor },
      };
    }

    const [engagements, total] = await this.prisma.$transaction([
      this.prisma.engagement.findMany({
        where,
        include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.engagement.count({ where }),
    ]);

    return {
      data: engagements.map((e) => this.serialize(e)),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * Retrieves the full engagement record including milestones and events.
   * If `userId` is provided, enforces that only parties to the engagement may view it.
   */
  async findOne(id: string, userId?: string) {
    const engagement = await this.prisma.engagement.findUnique({
      where: { id },
      include: {
        milestones: { orderBy: { milestoneIndex: 'asc' } },
        events: { orderBy: { ledger: 'desc' }, take: 20 },
      },
    });

    if (!engagement) throw new NotFoundException(`Engagement ${id} not found`);

    if (userId && engagement.clientId && engagement.freelancerId) {
      if (engagement.clientId !== userId && engagement.freelancerId !== userId) {
        throw new ForbiddenException('You do not have access to this engagement');
      }
    }

    return {
      ...this.serializeAmounts(maskCompanyFields(engagement)),
      isOverdue: isEngagementOverdue(engagement),
    };
  }

  /**
   * Calculates and retrieves the aggregated summary for an engagement.
   */
  async getSummary(id: string, userId: string): Promise<EngagementSummaryDto> {
    const engagement = await this.prisma.engagement.findUnique({
      where: { id },
      include: { milestones: true },
    });

    if (!engagement) {
      throw new NotFoundException('Engagement not found');
    }

    if (engagement.clientId !== userId && engagement.freelancerId !== userId) {
      throw new ForbiddenException('You do not have access to this engagement');
    }

    let totalAmount = BigInt(0);
    let releasedAmount = BigInt(0);
    let milestonesCompleted = 0;

    for (const milestone of engagement.milestones) {
      const amount = typeof milestone.amount === 'bigint' ? milestone.amount : BigInt(milestone.amount as any);
      totalAmount += amount;

      if (milestone.status === MilestoneStatus.CONFIRMED || milestone.status === MilestoneStatus.RESOLVED) {
        releasedAmount += amount;
        milestonesCompleted++;
      }
    }

    const lockedAmount = totalAmount - releasedAmount;

    return {
      totalAmount: totalAmount.toString(),
      releasedAmount: releasedAmount.toString(),
      lockedAmount: lockedAmount.toString(),
      milestonesTotal: engagement.milestones.length,
      milestonesCompleted,
    };
  }

  // ----------------------------------------------------------
  // LISTING Q&A (#622)
  // ----------------------------------------------------------

  /**
   * A recruiter asks a question on a public listing. The asker is stored so the
   * company can reply, but their identity is never exposed to other recruiters.
   */
  async askQuestion(listingId: string, user: User, body: string) {
    if (user.role !== UserRole.RECRUITER) {
      throw new ForbiddenException('Only recruiters may ask questions on listings');
    }
    if (!body || !body.trim()) {
      throw new BadRequestException('Question body is required');
    }

    const listing = await this.prisma.engagement.findUnique({ where: { id: listingId } });
    if (!listing) throw new NotFoundException(`Listing ${listingId} not found`);
    this.assertListingNotExpired(listing);

    const question = await this.prisma.listingQuestion.create({
      data: { listingId, askerId: user.id, body: body.trim() },
    });

    await this.notifications.notifyUser(
      listing.companyAddress,
      NotificationType.ENGAGEMENT_CREATED,
      `New question on "${listing.jobTitle}"`,
      `A recruiter asked a question on your listing "${listing.jobTitle}".`,
      { listingId, questionId: question.id },
    );

    return this.serializeQuestion(question, user, listing);
  }

  /** The owning company answers a question and the asker is notified. */
  async answerQuestion(listingId: string, questionId: string, user: User, answer: string) {
    if (!answer || !answer.trim()) {
      throw new BadRequestException('Answer body is required');
    }

    const listing = await this.prisma.engagement.findUnique({ where: { id: listingId } });
    if (!listing) throw new NotFoundException(`Listing ${listingId} not found`);
    this.assertListingOwner(listing, user);

    const question = await this.prisma.listingQuestion.findUnique({ where: { id: questionId } });
    if (!question || question.listingId !== listingId) {
      throw new NotFoundException(`Question ${questionId} not found on listing ${listingId}`);
    }

    const updated = await this.prisma.listingQuestion.update({
      where: { id: questionId },
      data: { answer: answer.trim(), answeredAt: new Date() },
    });

    await this.notifications.notifyUserById(
      question.askerId,
      NotificationType.ENGAGEMENT_CREATED,
      `Your question on "${listing.jobTitle}" was answered`,
      `The company answered your question on "${listing.jobTitle}".`,
      { listingId, questionId },
    );

    return this.serializeQuestion(updated, user, listing);
  }

  /** The owning company hides a question from public views. */
  async hideQuestion(listingId: string, questionId: string, user: User) {
    const listing = await this.prisma.engagement.findUnique({ where: { id: listingId } });
    if (!listing) throw new NotFoundException(`Listing ${listingId} not found`);
    this.assertListingOwner(listing, user);

    const question = await this.prisma.listingQuestion.findUnique({ where: { id: questionId } });
    if (!question || question.listingId !== listingId) {
      throw new NotFoundException(`Question ${questionId} not found on listing ${listingId}`);
    }

    const updated = await this.prisma.listingQuestion.update({
      where: { id: questionId },
      data: { hiddenAt: new Date() },
    });

    return this.serializeQuestion(updated, user, listing);
  }

  /**
   * Lists questions for a listing. Hidden questions are excluded unless the
   * viewer is the owning company. Asker identity is only revealed to the asker
   * themselves and to the owning company.
   */
  async listQuestions(listingId: string, viewer?: User) {
    const listing = await this.prisma.engagement.findUnique({ where: { id: listingId } });
    if (!listing) throw new NotFoundException(`Listing ${listingId} not found`);

    const isOwner = !!viewer && this.isListingOwner(listing, viewer);
    const questions = await this.prisma.listingQuestion.findMany({
      where: {
        listingId,
        ...(isOwner ? {} : { hiddenAt: null }),
      },
      orderBy: { createdAt: 'asc' },
    });

    return questions.map((q) => this.serializeQuestion(q, viewer, listing));
  }

  private isListingOwner(
    listing: { companyAddress: string; companyId?: string | null },
    user: { id?: string; stellarAddress?: string; role?: UserRole },
  ): boolean {
    if (user.role === UserRole.ADMIN) return true;
    if (listing.companyId && user.id && listing.companyId === user.id) return true;
    return !!user.stellarAddress && listing.companyAddress === user.stellarAddress;
  }

  private assertListingOwner(
    listing: { companyAddress: string; companyId?: string | null },
    user: { id?: string; stellarAddress?: string; role?: UserRole },
  ): void {
    if (!this.isListingOwner(listing, user)) {
      throw new ForbiddenException('Only the company that owns this listing may perform this action');
    }
  }

  /** Strips asker identity unless the viewer is the asker or the owning company. */
  private serializeQuestion(
    question: any,
    viewer: { id?: string; stellarAddress?: string; role?: UserRole } | undefined,
    listing: { companyAddress: string; companyId?: string | null },
  ) {
    const canSeeAsker =
      !!viewer && (viewer.id === question.askerId || this.isListingOwner(listing, viewer));
    const { askerId, ...rest } = question;
    return {
      ...rest,
      isOwnQuestion: !!viewer && viewer.id === question.askerId,
      ...(canSeeAsker ? { askerId } : {}),
    };
  }

  // ----------------------------------------------------------
  // LISTING EXPIRY & REPOST (#623)
  // ----------------------------------------------------------

  /**
   * Scheduled sweep: closes open listings past their `expiresAt` and notifies
   * the owning company. Guarded by a distributed lock so only one instance runs.
   */
  async closeExpiredListings(now = new Date()): Promise<{ closed: number }> {
    const run = async () => {
      const expired = await this.prisma.engagement.findMany({
        where: {
          expiresAt: { lte: now },
          status: { notIn: [EngagementStatus.EXPIRED, EngagementStatus.COMPLETED, EngagementStatus.CANCELLED] },
        },
      });

      for (const listing of expired) {
        await this.prisma.engagement.update({
          where: { id: listing.id },
          data: { status: EngagementStatus.EXPIRED },
        });

        await this.notifications.notifyUser(
          listing.companyAddress,
          NotificationType.ENGAGEMENT_CANCELLED,
          `Listing expired: ${listing.jobTitle}`,
          `Your listing "${listing.jobTitle}" (${listing.id}) has expired and is no longer visible in search. You can repost it to reopen.`,
          { engagementId: listing.id },
        );
      }

      if (expired.length > 0) {
        this.logger.log(`Closed ${expired.length} expired listing(s)`);
      }
      return { closed: expired.length };
    };

    if (!this.locks) return run();
    return this.locks.withLock(LISTING_EXPIRY_LOCK_KEY, LISTING_EXPIRY_LOCK_TTL_MS, run);
  }

  /** Reopens an expired listing with a fresh expiry window (company only). */
  async repost(listingId: string, user: User, expiryDays?: number) {
    const listing = await this.prisma.engagement.findUnique({ where: { id: listingId } });
    if (!listing) throw new NotFoundException(`Listing ${listingId} not found`);
    this.assertListingOwner(listing, user);

    if (listing.status !== EngagementStatus.EXPIRED && !this.isListingExpired(listing)) {
      throw new ConflictException('Only an expired listing can be reposted');
    }

    const days = expiryDays && expiryDays > 0 ? expiryDays : (Number(process.env.LISTING_EXPIRY_DAYS) || DEFAULT_LISTING_EXPIRY_DAYS);
    const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

    const updated = await this.prisma.engagement.update({
      where: { id: listingId },
      data: {
        status: EngagementStatus.PENDING_ACCEPTANCE,
        expiresAt,
      },
      include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
    });

    this.logger.log(`Listing ${listingId} reposted, new expiry ${expiresAt.toISOString()}`);
    return this.serialize(updated);
  }

  // ----------------------------------------------------------
  // NOTES
  // ----------------------------------------------------------

  async createNote(engagementId: string, user: { id: string; stellarAddress?: string; role: string }, body: string) {
    const engagement = await this.prisma.engagement.findUnique({ where: { id: engagementId } });
    if (!engagement) throw new NotFoundException(`Engagement ${engagementId} not found`);
    this.checkParticipant(engagement, user);

    return this.prisma.engagementNote.create({
      data: { engagementId, authorId: user.id, body },
    });
  }

  async findNotes(engagementId: string, user: { id: string; stellarAddress?: string; role: string }) {
    const engagement = await this.prisma.engagement.findUnique({ where: { id: engagementId } });
    if (!engagement) throw new NotFoundException(`Engagement ${engagementId} not found`);
    this.checkParticipant(engagement, user);

    return this.prisma.engagementNote.findMany({
      where: { engagementId },
      orderBy: { createdAt: 'asc' },
    });
  }

  private checkParticipant(
    engagement: { companyAddress: string; recruiterAddress: string; arbiterAddress: string },
    user: { stellarAddress?: string; role: string },
  ): void {
    if (user.role === UserRole.ADMIN) return;
    const parties = [engagement.companyAddress, engagement.recruiterAddress, engagement.arbiterAddress];
    if (!user.stellarAddress || !parties.includes(user.stellarAddress)) {
      throw new ForbiddenException('You are not a participant of this engagement');
    }
  }

  // ----------------------------------------------------------
  // CANCEL
  // ----------------------------------------------------------

  async cancelEngagement(engagementId: string, requestingUser: User) {
    const engagement = await this.prisma.engagement.findUnique({
      where: { id: engagementId },
    });

    if (!engagement) {
      throw new NotFoundException(`Engagement ${engagementId} not found`);
    }

    if (engagement.companyAddress !== requestingUser.stellarAddress) {
      throw new ForbiddenException('Only the company party may cancel this engagement');
    }

    if (
      engagement.status === EngagementStatus.CANCELLED ||
      engagement.status === EngagementStatus.COMPLETED
    ) {
      throw new ConflictException(
        `Cannot cancel an engagement with status '${engagement.status}'`,
      );
    }

    const txHash = await this.stellar.cancelEngagement(engagementId);
    this.logger.log(`On-chain cancel submitted for ${engagementId} (tx: ${txHash})`);

    const updated = await this.prisma.$transaction(async (tx) => {
      return tx.engagement.update({
        where: { id: engagementId },
        data: { status: EngagementStatus.CANCELLED },
        include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
      });
    });

    const notifyTitle = `Engagement Cancelled – ${engagement.jobTitle}`;
    const notifyMessage =
      `The engagement "${engagement.jobTitle}" (${engagementId}) has been cancelled by the company. ` +
      `On-chain transaction: ${txHash}`;

    await Promise.allSettled([
      this.notifications.notifyUser(
        engagement.companyAddress,
        NotificationType.ENGAGEMENT_CANCELLED,
        notifyTitle,
        notifyMessage,
        { engagementId, txHash },
      ),
      this.notifications.notifyUser(
        engagement.recruiterAddress,
        NotificationType.ENGAGEMENT_CANCELLED,
        notifyTitle,
        notifyMessage,
        { engagementId, txHash },
      ),
      this.notifications.notifyUser(
        engagement.arbiterAddress,
        NotificationType.ENGAGEMENT_CANCELLED,
        notifyTitle,
        notifyMessage,
        { engagementId, txHash },
      ),
    ]);

    this.logger.log(`Engagement ${engagementId} cancelled and all parties notified`);
    return this.serialize(updated);
  }

  // ----------------------------------------------------------
  // REQUEST REPLACEMENT
  // ----------------------------------------------------------

  async requestReplacement(
    engagementId: string,
    requestingUser: User,
    reason?: string,
  ) {
    const engagement = await this.prisma.engagement.findUnique({
      where: { id: engagementId },
    });

    if (!engagement) {
      throw new NotFoundException(`Engagement ${engagementId} not found`);
    }

    if (engagement.companyAddress !== requestingUser.stellarAddress) {
      throw new ForbiddenException(
        'Only the company party may request a candidate replacement',
      );
    }

    if (
      engagement.status === EngagementStatus.CANCELLED ||
      engagement.status === EngagementStatus.COMPLETED ||
      engagement.status === EngagementStatus.REPLACEMENT_REQUESTED
    ) {
      throw new ConflictException(
        `Cannot request replacement for an engagement with status '${engagement.status}'`,
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      return tx.engagement.update({
        where: { id: engagementId },
        data: { status: EngagementStatus.REPLACEMENT_REQUESTED },
        include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
      });
    });

    const notifyTitle = `Replacement Requested – ${engagement.jobTitle}`;
    const reasonSuffix = reason ? ` Reason: "${reason}"` : '';
    const notifyMessage =
      `The company has requested a candidate replacement for engagement ` +
      `"${engagement.jobTitle}" (${engagementId}).${reasonSuffix}`;

    await Promise.allSettled([
      this.notifications.notifyUser(
        engagement.companyAddress,
        NotificationType.REPLACEMENT_REQUESTED,
        notifyTitle,
        notifyMessage,
        { engagementId, reason: reason ?? null },
      ),
      this.notifications.notifyUser(
        engagement.recruiterAddress,
        NotificationType.REPLACEMENT_REQUESTED,
        notifyTitle,
        notifyMessage,
        { engagementId, reason: reason ?? null },
      ),
      this.notifications.notifyUser(
        engagement.arbiterAddress,
        NotificationType.REPLACEMENT_REQUESTED,
        notifyTitle,
        notifyMessage,
        { engagementId, reason: reason ?? null },
      ),
    ]);

    this.logger.log(
      `Engagement ${engagementId} replacement requested and all parties notified`,
    );
    return this.serialize(updated);
  }

  // ----------------------------------------------------------
  // SYNC FROM CHAIN
  // ----------------------------------------------------------

  /**
   * Re-read the engagement status from Stellar and update the DB.
   * Called by EventsService after relevant on-chain events, or manually.
   */
  async syncFromChain(engagementId: string) {
    try {
      const { nativeToScVal } = await import('@stellar/stellar-sdk');
      const onChain = await this.stellar.simulateContractCall('get_engagement', [
        nativeToScVal(engagementId, { type: 'string' }),
      ]);
      if (!onChain) return;

      const engagement = await this.prisma.engagement.findUnique({
        where: { id: engagementId },
      });
      if (!engagement) return;

      const releasedAmount = BigInt(onChain.released_amount ?? 0);
      const { balance: escrowBalance } = await this.stellar.getBalance(
        this.stellar.getContractId(),
        engagement.tokenAddress,
      );
      const expectedEscrowBalance = engagement.totalAmount - releasedAmount;
      const fundingShortfall = escrowBalance !== expectedEscrowBalance;

      const statusMap: Record<string, EngagementStatus> = {
        Active: EngagementStatus.ACTIVE,
        Completed: EngagementStatus.COMPLETED,
        Cancelled: EngagementStatus.CANCELLED,
        ReplacementRequested: EngagementStatus.REPLACEMENT_REQUESTED,
      };

      // Retry the funding rate snapshot if the provider was unavailable at accept time (#469)
      const fundingRateUsd = engagement.txHash && engagement.fundingRateUsd == null
        ? await this.fetchUsdRate(engagement.tokenAddress)
        : null;

      const newStatus = statusMap[onChain.status] ?? EngagementStatus.ACTIVE;

      await this.prisma.engagement.update({
        where: { id: engagementId },
        data: {
          status: newStatus,
          releasedAmount,
          escrowBalance,
          fundingShortfall,
          ...(fundingRateUsd != null ? { fundingRateUsd, fundingRateAt: new Date() } : {}),
        },
      });

      if (newStatus === EngagementStatus.COMPLETED && engagement.status !== EngagementStatus.COMPLETED) {
        await this.sendSurveyNotifications(engagementId);
      }

      if (fundingShortfall && !engagement.fundingShortfall) {
        const message =
          `Engagement ${engagementId} has a funding shortfall. ` +
          `Expected ${expectedEscrowBalance.toString()} stroops, ` +
          `but the escrow contains ${escrowBalance.toString()} stroops.`;
        await Promise.all([
          this.notifications.notifyUser(
            engagement.companyAddress,
            NotificationType.FUNDING_SHORTFALL_DETECTED,
            'Engagement funding shortfall detected',
            message,
            { engagementId, expectedEscrowBalance: expectedEscrowBalance.toString(), escrowBalance: escrowBalance.toString() },
          ),
          this.notifications.notifyUser(
            engagement.recruiterAddress,
            NotificationType.FUNDING_SHORTFALL_DETECTED,
            'Engagement funding shortfall detected',
            message,
            { engagementId, expectedEscrowBalance: expectedEscrowBalance.toString(), escrowBalance: escrowBalance.toString() },
          ),
        ]);
      }

      this.logger.log(`Synced engagement ${engagementId} from chain`);
    } catch (error) {
      this.logger.error(`Failed to sync ${engagementId}`, error.message);
    }
  }

  // ----------------------------------------------------------
  // STATUS MANAGEMENT
  // ----------------------------------------------------------

  async updateStatus(
    engagementId: string,
    newStatus: EngagementStatus,
    requestingUserId: string,
    reason?: string,
  ) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const current = await tx.engagement.findUniqueOrThrow({
        where: { id: engagementId },
        select: { status: true },
      });

      const result = await tx.engagement.update({
        where: { id: engagementId },
        data: { status: newStatus },
      });

      await this.auditLog.record(tx, {
        engagementId,
        fromStatus: current.status,
        toStatus: newStatus,
        changedBy: requestingUserId,
        reason,
      });

      return result;
    });

    if (newStatus === EngagementStatus.COMPLETED) {
      await this.sendSurveyNotifications(engagementId);
    }

    return updated;
  }

  // ----------------------------------------------------------
  // POST-ENGAGEMENT SATISFACTION SURVEY (#617)
  // ----------------------------------------------------------

  /**
   * Sends an NPS-style survey notification to both parties when an engagement
   * completes. Failures are logged and swallowed so completion is never blocked.
   */
  async sendSurveyNotifications(engagementId: string): Promise<void> {
    try {
      const engagement = await this.prisma.engagement.findUnique({
        where: { id: engagementId },
        select: { id: true, jobTitle: true, companyAddress: true, recruiterAddress: true },
      });
      if (!engagement) return;

      const title = `How did "${engagement.jobTitle}" go?`;
      const message =
        `The engagement "${engagement.jobTitle}" (${engagementId}) has completed. ` +
        `Please rate your satisfaction from 0 to 10.`;

      const recipients = [engagement.companyAddress, engagement.recruiterAddress].filter(Boolean);
      await Promise.allSettled(
        recipients.map((address) =>
          this.notifications.notifyUser(
            address,
            NotificationType.SURVEY_REQUEST,
            title,
            message,
            { engagementId, surveyUrl: `/engagements/${engagementId}/survey` },
          ),
        ),
      );
    } catch (error) {
      this.logger.error(`Failed to send survey notifications for ${engagementId}`, error?.message);
    }
  }

  /**
   * Records a post-engagement satisfaction response (score 0–10, optional comment).
   * Only parties to the engagement may respond, and each user may respond once.
   */
  async submitSurvey(
    engagementId: string,
    user: { id: string; stellarAddress?: string; role: string },
    dto: { score: number; comment?: string },
  ) {
    const engagement = await this.prisma.engagement.findUnique({
      where: { id: engagementId },
      select: { id: true, companyAddress: true, recruiterAddress: true, arbiterAddress: true },
    });
    if (!engagement) throw new NotFoundException(`Engagement ${engagementId} not found`);

    if (user.role !== UserRole.ADMIN) {
      const parties = [engagement.companyAddress, engagement.recruiterAddress];
      if (!user.stellarAddress || !parties.includes(user.stellarAddress)) {
        throw new ForbiddenException('Only parties to this engagement may submit a survey response');
      }
    }

    const score = dto?.score;
    if (typeof score !== 'number' || !Number.isInteger(score) || score < 0 || score > 10) {
      throw new BadRequestException('score must be an integer between 0 and 10');
    }

    const existing = await this.prisma.engagementSurveyResponse.findUnique({
      where: { engagementId_userId: { engagementId, userId: user.id } },
    });
    if (existing) {
      throw new ConflictException('You have already submitted a survey response for this engagement');
    }

    const response = await this.prisma.engagementSurveyResponse.create({
      data: {
        engagementId,
        userId: user.id,
        score,
        comment: dto.comment ?? null,
      },
    });

    this.logger.log(`Survey response recorded for engagement ${engagementId} by user ${user.id}`);
    return response;
  }

  /**
   * Returns the caller's own survey response for an engagement. Responses are
   * never exposed to the other party — only the respondent or an admin may read them.
   */
  async getSurveyResponse(
    engagementId: string,
    user: { id: string; role: string },
  ) {
    const response = await this.prisma.engagementSurveyResponse.findUnique({
      where: { engagementId_userId: { engagementId, userId: user.id } },
    });
    if (!response) {
      throw new NotFoundException('No survey response found for this engagement');
    }
    return response;
  }

  /**
   * Computes Net Promoter Score over time for admins.
   * Promoters: 9–10, Passives: 7–8, Detractors: 0–6.
   * NPS = ((promoters - detractors) / total) * 100, rounded to 2 decimals.
   */
  async getNpsOverTime(options: { from?: string; to?: string; granularity?: 'day' | 'week' | 'month' } = {}) {
    const { from, to, granularity = 'month' } = options;

    const where: any = {};
    if (from || to) {
      where.createdAt = {};
      if (from) where.createdAt.gte = new Date(from);
      if (to) where.createdAt.lte = new Date(to);
    }

    const responses = await this.prisma.engagementSurveyResponse.findMany({
      where,
      select: { score: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });

    const bucketKey = (date: Date): string => {
      const d = new Date(date);
      if (granularity === 'day') return d.toISOString().slice(0, 10);
      if (granularity === 'week') {
        const day = d.getUTCDay();
        const diff = (day + 6) % 7; // Monday-based week start
        d.setUTCDate(d.getUTCDate() - diff);
        return d.toISOString().slice(0, 10);
      }
      return d.toISOString().slice(0, 7);
    };

    const buckets = new Map<string, { promoters: number; passives: number; detractors: number; total: number }>();
    let promoters = 0;
    let passives = 0;
    let detractors = 0;

    for (const r of responses) {
      const key = bucketKey(r.createdAt);
      const bucket = buckets.get(key) ?? { promoters: 0, passives: 0, detractors: 0, total: 0 };
      bucket.total++;
      if (r.score >= 9) {
        bucket.promoters++;
        promoters++;
      } else if (r.score >= 7) {
        bucket.passives++;
        passives++;
      } else {
        bucket.detractors++;
        detractors++;
      }
      buckets.set(key, bucket);
    }

    const computeNps = (p: number, d: number, total: number): number | null =>
      total === 0 ? null : Math.round(((p - d) / total) * 10000) / 100;

    const series = Array.from(buckets.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([period, b]) => ({
        period,
        total: b.total,
        promoters: b.promoters,
        passives: b.passives,
        detractors: b.detractors,
        nps: computeNps(b.promoters, b.detractors, b.total),
      }));

    const total = responses.length;
    return {
      granularity,
      totalResponses: total,
      promoters,
      passives,
      detractors,
      nps: computeNps(promoters, detractors, total),
      series,
    };
  }

  // ----------------------------------------------------------
  // HELPERS
  // ----------------------------------------------------------

  async recuseArbiter(engagementId: string, userId: string, userRole: UserRole) {
    const engagement = await this.prisma.engagement.findUnique({
      where: { id: engagementId },
      include: { arbiter: true },
    });
    if (!engagement) throw new NotFoundException('Engagement not found');

    if (userRole !== UserRole.ARBITER || !engagement.arbiter || engagement.arbiter.id !== userId) {
      throw new ForbiddenException('Only the assigned arbiter can recuse themselves');
    }

    // Notify all admins
    const admins = await this.prisma.user.findMany({
      where: { role: UserRole.ADMIN, deactivatedAt: null },
    });

    for (const admin of admins) {
      await this.notifications.notifyUserById(
        admin.id,
        NotificationType.ARBITER_RECUSAL_REQUESTED,
        'Arbiter Recusal Requested',
        `Arbiter ${engagement.arbiter?.name} has recused themselves from engagement ${engagementId}. Please reassign.`,
        { engagementId, arbiterId: userId },
      );
    }

    return { message: 'Recusal request sent successfully' };
  }

  // ----------------------------------------------------------
  // ARCHIVE / RESTORE
  // ----------------------------------------------------------

  async archive(engagementId: string) {
    const engagement = await this.prisma.engagement.findUnique({
      where: { id: engagementId },
    });
    if (!engagement) {
      throw new NotFoundException(`Engagement ${engagementId} not found`);
    }
    if (engagement.archivedAt) {
      throw new ConflictException(`Engagement ${engagementId} is already archived`);
    }

    const updated = await this.prisma.engagement.update({
      where: { id: engagementId },
      data: { archivedAt: new Date() },
      include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
    });

    this.logger.log(`Engagement ${engagementId} archived`);
    return this.serialize(updated);
  }

  async restore(engagementId: string) {
    const engagement = await this.prisma.engagement.findUnique({
      where: { id: engagementId },
    });
    if (!engagement) {
      throw new NotFoundException(`Engagement ${engagementId} not found`);
    }
    if (!engagement.archivedAt) {
      throw new ConflictException(`Engagement ${engagementId} is not archived`);
    }

    const updated = await this.prisma.engagement.update({
      where: { id: engagementId },
      data: { archivedAt: null },
      include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
    });

    this.logger.log(`Engagement ${engagementId} restored`);
    return this.serialize(updated);
  }

  async bulkArchive(userId: string, ids: string[]) {
    const TERMINAL = [EngagementStatus.COMPLETED, EngagementStatus.CANCELLED];
    const results: Array<{ id: string; status: 'archived' | 'skipped' | 'error'; reason?: string }> = [];

    for (const id of ids) {
      try {
        const engagement = await this.prisma.engagement.findUnique({ where: { id } });

        if (!engagement) {
          results.push({ id, status: 'error', reason: 'Not found' });
          continue;
        }
        if (engagement.archivedAt) {
          results.push({ id, status: 'skipped', reason: 'Already archived' });
          continue;
        }
        if (!TERMINAL.includes(engagement.status)) {
          results.push({ id, status: 'skipped', reason: `Non-terminal status: ${engagement.status}` });
          continue;
        }

        await this.prisma.$transaction(async (tx) => {
          await tx.engagement.update({
            where: { id },
            data: { archivedAt: new Date() },
          });
          await this.auditLog.record(tx, {
            engagementId: id,
            fromStatus: engagement.status,
            toStatus: engagement.status, // status unchanged; this records the archive action
            changedBy: userId,
            reason: 'bulk-archive',
          });
        });

        results.push({ id, status: 'archived' });
        this.logger.log(`Engagement ${id} bulk-archived by ${userId}`);
      } catch (err: any) {
        results.push({ id, status: 'error', reason: err?.message ?? 'Unknown error' });
      }
    }

    return {
      archived: results.filter((r) => r.status === 'archived').length,
      skipped: results.filter((r) => r.status === 'skipped').length,
      errors: results.filter((r) => r.status === 'error').length,
      results,
    };
  }

  // ----------------------------------------------------------
  // TAGS (#252)
  // ----------------------------------------------------------

  async updateTags(engagementId: string, tags: string[]): Promise<any> {
    const engagement = await this.prisma.engagement.findUnique({
      where: { id: engagementId },
    });
    if (!engagement) {
      throw new NotFoundException(`Engagement ${engagementId} not found`);
    }

    const updated = await this.prisma.engagement.update({
      where: { id: engagementId },
      data: { tags },
      include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
    });

    this.logger.log(`Tags updated on engagement ${engagementId}: [${tags.join(', ')}]`);
    return this.serialize(updated);
  }

  /**
   * Updates engagement-level settings such as sequential milestone approval (#473)
   * and confidential mode (#569).
   */
  async updateSettings(
    engagementId: string,
    settings: { sequentialMilestones?: boolean; confidential?: boolean },
  ): Promise<any> {
    const engagement = await this.prisma.engagement.findUnique({
      where: { id: engagementId },
    });
    if (!engagement) {
      throw new NotFoundException(`Engagement ${engagementId} not found`);
    }

    const data: Record<string, boolean> = {};
    if (settings.sequentialMilestones !== undefined) {
      data.sequentialMilestones = settings.sequentialMilestones;
    }
    if (settings.confidential !== undefined) {
      data.confidential = settings.confidential;
    }

    const updated = await this.prisma.engagement.update({
      where: { id: engagementId },
      data,
      include: { milestones: { orderBy: { milestoneIndex: 'asc' } } },
    });

    this.logger.log(`Settings updated on engagement ${engagementId}`);
    return this.serialize(updated);
  }

  // ----------------------------------------------------------
  // CSV BULK IMPORT (#254)
  // ----------------------------------------------------------

  /**
   * Parses a multipart CSV upload and attempts to create each row as an engagement.
   * Invalid rows are collected in the errors report without stopping the rest of the batch.
   *
   * Expected CSV columns:
   *   engagementId, companyAddress, recruiterAddress, arbiterAddress, tokenAddress,
   *   totalAmount, jobTitle, jobDescription (opt), salaryRange (opt), location (opt),
   *   tags (opt, pipe-separated e.g. "engineering|urgent")
   *
   * The CSV must include a header row.
   */
  async importFromCsv(user: User, file: Express.Multer.File) {
    if (!file?.buffer) {
      throw new BadRequestException('No file provided or file is empty');
    }

    const csv = file.buffer.toString('utf-8');
    const lines = csv.split(/\r?\n/).filter((l) => l.trim().length > 0);

    if (lines.length < 2) {
      throw new BadRequestException('CSV file must contain a header row and at least one data row');
    }

    const REQUIRED_COLUMNS = [
      'engagementId', 'companyAddress', 'recruiterAddress', 'arbiterAddress',
      'tokenAddress', 'totalAmount', 'jobTitle',
    ];

    const headers = lines[0].split(',').map((h) => h.trim());
    const missingRequired = REQUIRED_COLUMNS.filter((c) => !headers.includes(c));
    if (missingRequired.length > 0) {
      throw new BadRequestException(
        `CSV is missing required column(s): ${missingRequired.join(', ')}`,
      );
    }

    const results: Array<{ row: number; engagementId?: string; success: boolean; error?: string }> = [];
    let successCount = 0;
    let failureCount = 0;

    for (let i = 1; i < lines.length; i++) {
      const rowNum = i + 1; // 1-based, accounting for header at row 1
      try {
        const values = this.parseCsvLine(lines[i]);
        const row: Record<string, string> = {};
        headers.forEach((h, idx) => {
          row[h] = values[idx]?.trim() ?? '';
        });

        // Per-row required-field validation
        const rowMissing = REQUIRED_COLUMNS.filter((c) => !row[c]);
        if (rowMissing.length > 0) {
          throw new Error(`Missing required field(s): ${rowMissing.join(', ')}`);
        }

        const dto: CreateEngagementDto = {
          engagementId: row['engagementId'],
          companyAddress: row['companyAddress'],
          recruiterAddress: row['recruiterAddress'],
          arbiterAddress: row['arbiterAddress'],
          tokenAddress: row['tokenAddress'],
          totalAmount: row['totalAmount'],
          jobTitle: row['jobTitle'],
          jobDescription: row['jobDescription'] || undefined,
          salaryRange: row['salaryRange'] || undefined,
          location: row['location'] || undefined,
          // CSV import does not support milestone configuration inline — use templates for that
          milestones: [],
        };

        await this.create(user, dto);
        successCount++;
        results.push({ row: rowNum, engagementId: dto.engagementId, success: true });
      } catch (error) {
        failureCount++;
        results.push({ row: rowNum, success: false, error: error.message ?? String(error) });
        this.logger.warn(`CSV import row ${rowNum} failed: ${error.message}`);
      }
    }

    this.logger.log(`CSV import complete: ${successCount} created, ${failureCount} failed`);
    return {
      totalRows: lines.length - 1,
      successCount,
      failureCount,
      results,
    };
  }

  /** Splits a single CSV line, handling double-quoted fields. */
  private parseCsvLine(line: string): string[] {
    const result: string[] = [];
    let current = '';
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        result.push(current);
        current = '';
      } else {
        current += ch;
      }
    }
    result.push(current);
    return result;
  }

  private serialize(engagement: any) {
    const masked = maskCompanyFields(engagement);
    return {
      ...masked,
      totalAmount: masked.totalAmount?.toString(),
      releasedAmount: masked.releasedAmount?.toString(),
      escrowBalance: masked.escrowBalance?.toString() ?? null,
      isOverdue: isEngagementOverdue(masked),
      milestones: masked.milestones?.map((m: any) => ({
        ...m,
        paymentReleased: m.paymentReleased?.toString() ?? null,
      })),
    };
  }

  /**
   * Helper utility to deeply convert BigInts to strings within an object.
   */
  private serializeAmounts(obj: any): any {
    return JSON.parse(
      JSON.stringify(obj, (key, value) =>
        typeof value === 'bigint' ? value.toString() : value
      )
    );
  }

  // ----------------------------------------------------------
  // ADMIN OVERRIDES
  // ----------------------------------------------------------

  async updateEngagementStatusByAdmin(
    engagementId: string,
    newStatus: EngagementStatus,
    reason: string,
    adminId: string,
  ) {
    const engagement = await this.prisma.engagement.findUnique({
      where: { id: engagementId },
    });

    if (!engagement) {
      throw new NotFoundException(`Engagement ${engagementId} not found`);
    }

    const oldStatus = engagement.status;

    await this.prisma.$transaction(async (tx) => {
      await tx.engagement.update({
        where: { id: engagementId },
        data: { status: newStatus },
      });

      await this.auditLog.record(tx, {
        engagementId,
        fromStatus: oldStatus,
        toStatus: newStatus,
        changedBy: adminId,
        reason,
      });

      // Notify all parties involved in the engagement
      const usersToNotify = [
        engagement.companyAddress,
        engagement.recruiterAddress,
        engagement.arbiterAddress,
      ];

      for (const address of usersToNotify) {
        await this.notifications.notifyUser(
          address,
          NotificationType.ENGAGEMENT_CANCELLED, // Using CANCELLED as a generic override notification type for now
          `Engagement ${engagementId} status updated by Admin`,
          `The status of engagement ${engagementId} has been manually changed from ${oldStatus} to ${newStatus} by an administrator. Reason: ${reason}`,
          { engagementId, oldStatus, newStatus, reason },
        );
      }
    });

    this.logger.log(
      `Admin ${adminId} updated engagement ${engagementId} status from ${oldStatus} to ${newStatus}. Reason: ${reason}`,
    );

    if (newStatus === EngagementStatus.COMPLETED && oldStatus !== EngagementStatus.COMPLETED) {
      await this.sendSurveyNotifications(engagementId);
    }

    return this.findOne(engagementId);
  }
}
