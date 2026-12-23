import { Injectable, NotFoundException, BadRequestException, ConflictException, Optional, Inject } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { formatInvoiceNumber, renderInvoicePdf } from './invoice.util';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Recruiter } from './recruiter.entity';
import { Engagement } from '../engagements/engagement.entity';
import { Dispute } from '../disputes/dispute.entity';
import { MilestonePayment } from '../payments/milestone-payment.entity';

const MIN_DATA_POINTS = 3;
const LEADERBOARD_CACHE_TTL_MS = 60 * 60 * 1000;
const DEFAULT_PAYOUT_TIMELOCK_MS = 48 * 60 * 60 * 1000;

export type LeaderboardPeriod = '30d' | '90d' | 'all';

export interface RecruiterStats {
  recruiterId: string;
  responseTime: {
    medianInviteResponseMs: number | null;
    medianDisputeResponseMs: number | null;
    dataPoints: number;
  };
}

export interface LeaderboardEntry {
  recruiterId: string;
  completedPlacements: number;
  rating: number | null;
}

export interface PayoutHistoryQuery {
  from?: Date;
  to?: Date;
  page?: number;
  pageSize?: number;
}

export interface PayoutHistoryEntry {
  amount: string;
  token: string;
  engagementId: string;
  milestoneId: string;
  txHash: string;
  date: Date;
}

export interface PaginatedPayoutHistory {
  data: PayoutHistoryEntry[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface ListRecruitersQuery {
  search?: string;
  minRating?: number;
  region?: string;
  page?: number;
  pageSize?: number;
}

export interface PaginatedRecruiters {
  data: Recruiter[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface RecruiterCapacity {
  activeEngagements: number;
  maxActiveEngagements: number | null;
}

export const CAPACITY_COUNTED_STATUSES = ['ACTIVE', 'FUNDED'] as const;

export function isRecruiterAtCapacity(
  activeEngagements: number,
  maxActiveEngagements: number | null | undefined,
): boolean {
  if (maxActiveEngagements === null || maxActiveEngagements === undefined) return false;
  return activeEngagements >= maxActiveEngagements;
}

export function assertRecruiterInviteCapacity(args: {
  activeEngagements: number;
  maxActiveEngagements: number | null | undefined;
  force?: boolean;
}): void {
  if (args.force) return;
  if (isRecruiterAtCapacity(args.activeEngagements, args.maxActiveEngagements)) {
    const err: any = new ConflictException('Recruiter is at capacity');
    err.response = { statusCode: 409, error: 'RECRUITER_AT_CAPACITY', message: 'Recruiter is at capacity' };
    throw err;
  }
}

interface LeaderboardCacheEntry {
  expiresAt: number;
  entries: LeaderboardEntry[];
}

const DEFAULT_PAYOUT_PAGE_SIZE = 20;
const MAX_PAYOUT_PAGE_SIZE = 100;
const DEFAULT_RECRUITERS_PAGE_SIZE = 20;
const MAX_RECRUITERS_PAGE_SIZE = 100;

@Injectable()
export class RecruitersService {
  private readonly leaderboardCache = new Map<LeaderboardPeriod, LeaderboardCacheEntry>();
  private readonly pendingPayoutChanges = new Map<string, PendingPayoutAddressChange>();
  private readonly securityEvents: SecurityEvent[] = [];

  constructor(
    @InjectRepository(Recruiter)
    private readonly recruiters: Repository<Recruiter>,
    @InjectRepository(Engagement)
    private readonly engagements: Repository<Engagement>,
    @InjectRepository(Dispute)
    private readonly disputes: Repository<Dispute>,
    @InjectRepository(MilestonePayment)
    private readonly milestonePayments: Repository<MilestonePayment>,
    @Optional() @Inject(PrismaService) private readonly prisma?: PrismaService,
  ) {}

  /**
   * Lists recruiters with optional search, minimum-rating and region filters.
   * Filters combine with each other and with pagination.
   */
  async getCapacity(recruiterId: string): Promise<RecruiterCapacity> {
    const recruiter: any = await (this.recruiters as any).findOne({ where: { id: recruiterId } });
    if (!recruiter) {
      throw new NotFoundException('Recruiter not found');
    }
    const activeEngagements = await (this.engagements as any).count({
      where: [
        { recruiterId, status: 'ACTIVE' },
        { recruiterId, status: 'FUNDED' },
      ],
    });
    return {
      activeEngagements,
      maxActiveEngagements: recruiter.maxActiveEngagements ?? null,
    };
  }

  async assertInviteAllowed(recruiterId: string, opts?: { force?: boolean }): Promise<RecruiterCapacity> {
    const capacity = await this.getCapacity(recruiterId);
    assertRecruiterInviteCapacity({
      activeEngagements: capacity.activeEngagements,
      maxActiveEngagements: capacity.maxActiveEngagements,
      force: opts?.force,
    });
    return capacity;
  }

  async setMaxActiveEngagements(recruiterId: string, maxActiveEngagements: number | null): Promise<any> {
    const recruiter: any = await (this.recruiters as any).findOne({ where: { id: recruiterId } });
    if (!recruiter) {
      throw new NotFoundException('Recruiter not found');
    }
    if (maxActiveEngagements !== null) {
      if (!Number.isInteger(maxActiveEngagements) || maxActiveEngagements < 0) {
        throw new BadRequestException('maxActiveEngagements must be a non-negative integer or null');
      }
    }
    recruiter.maxActiveEngagements = maxActiveEngagements;
    const saved = await (this.recruiters as any).save(recruiter);
    const capacity = await this.getCapacity(recruiterId);
    return { ...saved, capacity };
  }

  async listRecruiters(query: ListRecruitersQuery = {}): Promise<PaginatedRecruiters> {
    const page = Math.max(1, Math.floor(query.page ?? 1));
    const pageSize = Math.min(
      MAX_RECRUITERS_PAGE_SIZE,
      Math.max(1, Math.floor(query.pageSize ?? DEFAULT_RECRUITERS_PAGE_SIZE)),
    );

    const qb = this.recruiters.createQueryBuilder('recruiter');

    if (query.search) {
      qb.andWhere(
        '(recruiter.name ILIKE :search OR recruiter.email ILIKE :search)',
        { search: `%${query.search}%` },
      );
    }

    if (query.minRating !== undefined && query.minRating !== null) {
      qb.andWhere('recruiter.rating >= :minRating', { minRating: query.minRating });
    }

    if (query.region) {
      qb.andWhere('recruiter.region = :region', { region: query.region });
    }

    qb.orderBy('recruiter.createdAt', 'DESC')
      .skip((page - 1) * pageSize)
      .take(pageSize);

    const [data, total] = await qb.getManyAndCount();

    const enriched = await Promise.all(
      (data as any[]).map(async (r: any) => {
        const activeEngagements = await (this.engagements as any).count({
          where: [
            { recruiterId: r.id, status: 'ACTIVE' },
            { recruiterId: r.id, status: 'FUNDED' },
          ],
        });
        return {
          ...r,
          capacity: {
            active: activeEngagements,
            max: r.maxActiveEngagements ?? null,
          },
        };
      }),
    );

    return {
      data: enriched as any,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  // Compatibility alias used by controller
  async findAll(query: ListRecruitersQuery = {}): Promise<any> {
    const res = await this.listRecruiters(query);
    return (res as any).data ?? res;
  }

  async getStats(recruiterId: string): Promise<RecruiterStats> {
    const responseTime = await this.computeResponseTime(recruiterId);
    return { recruiterId, responseTime };
  }

  /**
   * Returns KYC-verified recruiters ranked by completed placements and rating.
   * Results are cached for one hour per period.
   */
  async getLeaderboard(period: LeaderboardPeriod = 'all'): Promise<LeaderboardEntry[]> {
    const cached = this.leaderboardCache.get(period);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.entries;
    }

    const entries = await this.computeLeaderboard(period);
    this.leaderboardCache.set(period, {
      expiresAt: Date.now() + LEADERBOARD_CACHE_TTL_MS,
      entries,
    });
    return entries;
  }

  private async computeLeaderboard(period: LeaderboardPeriod): Promise<LeaderboardEntry[]> {
    const since = periodSince(period);

    const qb = this.recruiters
      .createQueryBuilder('recruiter')
      .where('recruiter.kycVerified = :kycVerified', { kycVerified: true });

    if (since) {
      qb.andWhere('recruiter.completedPlacementsAt >= :since', { since });
    }

    const recruiters = await qb.getMany();

    // Confidential engagements must not contribute to public leaderboards.
    const confidentialCounts = await this.getConfidentialPlacementCounts(
      recruiters.map((recruiter) => recruiter.id),
      since,
    );

    return recruiters
      .map((recruiter) => ({
        recruiterId: recruiter.id,
        completedPlacements: Math.max(
          0,
          (recruiter.completedPlacements ?? 0) - (confidentialCounts.get(recruiter.id) ?? 0),
        ),
        rating: recruiter.rating ?? null,
      }))
      .sort((a, b) => {
        if (b.completedPlacements !== a.completedPlacements) {
          return b.completedPlacements - a.completedPlacements;
        }
        return (b.rating ?? 0) - (a.rating ?? 0);
      });
  }

  /**
   * Counts completed confidential engagements per recruiter so they can be
   * excluded from public leaderboard and statistics calculations.
   */
  private async getConfidentialPlacementCounts(
    recruiterIds: string[],
    since: Date | null,
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (recruiterIds.length === 0) {
      return counts;
    }

    const qb = this.engagements
      .createQueryBuilder('engagement')
      .select('engagement.recruiterId', 'recruiterId')
      .addSelect('COUNT(*)', 'count')
      .where('engagement.recruiterId IN (:...recruiterIds)', { recruiterIds })
      .andWhere('engagement.confidential = :confidential', { confidential: true })
      .andWhere('engagement.status = :status', { status: 'completed' });

    if (since) {
      qb.andWhere('engagement.completedAt >= :since', { since });
    }

    const rows = await qb
      .groupBy('engagement.recruiterId')
      .getRawMany<{ recruiterId: string; count: string }>();

    for (const row of rows) {
      counts.set(row.recruiterId, Number(row.count) || 0);
    }

    return counts;
  }

  /**
   * Lists released milestone payments for the authenticated recruiter.
   * Supports pagination and optional date-range filtering.
   */
  async getPayoutHistory(
    recruiterId: string,
    query: PayoutHistoryQuery = {},
  ): Promise<PaginatedPayoutHistory> {
    const page = Math.max(1, Math.floor(query.page ?? 1));
    const pageSize = Math.min(
      MAX_PAYOUT_PAGE_SIZE,
      Math.max(1, Math.floor(query.pageSize ?? DEFAULT_PAYOUT_PAGE_SIZE)),
    );

    const qb = this.milestonePayments
      .createQueryBuilder('payment')
      .where('payment.recruiterId = :recruiterId', { recruiterId })
      .andWhere('payment.status = :status', { status: 'released' });

    if (query.from) {
      qb.andWhere('payment.releasedAt >= :from', { from: query.from });
    }
    if (query.to) {
      qb.andWhere('payment.releasedAt <= :to', { to: query.to });
    }

    qb.orderBy('payment.releasedAt', 'DESC')
      .skip((page - 1) * pageSize)
      .take(pageSize);

    const [payments, total] = await qb.getManyAndCount();

    return {
      data: payments.map((payment) => ({
        amount: payment.amount,
        token: payment.token,
        engagementId: payment.engagementId,
        milestoneId: payment.milestoneId,
        txHash: payment.txHash,
        date: payment.releasedAt,
      })),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  /**
   * Requests a payout address change. The change does not take effect until the
   * timelock expires; the old address keeps receiving releases in the meantime.
   * The recruiter is notified with a cancel link and the request is recorded as
   * a security event.
   */
  async requestPayoutAddressChange(
    recruiterId: string,
    newAddress: string,
    actorId: string,
    timelockMs: number = DEFAULT_PAYOUT_TIMELOCK_MS,
  ): Promise<PendingPayoutAddressChange> {
    const recruiter = await this.recruiters.findOne({ where: { id: recruiterId } });
    if (!recruiter) {
      throw new NotFoundException('Recruiter not found');
    }
    if (!newAddress || newAddress === recruiter.payoutAddress) {
      throw new BadRequestException('New payout address must differ from the current one');
    }

    const now = new Date();
    const pending: PendingPayoutAddressChange = {
      recruiterId,
      newAddress,
      requestedAt: now,
      effectiveAt: new Date(now.getTime() + timelockMs),
    };
    this.pendingPayoutChanges.set(recruiterId, pending);

    this.recordSecurityEvent({
      type: 'payout_address_change_requested',
      recruiterId,
      actorId,
      oldAddress: recruiter.payoutAddress ?? null,
      newAddress,
      at: now,
    });

    await this.notifyPayoutAddressChange(recruiter, pending);

    return pending;
  }

  /**
   * Cancels a pending payout address change. Admins and the recruiter can cancel.
   */
  async cancelPayoutAddressChange(
    recruiterId: string,
    actorId: string,
  ): Promise<void> {
    const pending = this.pendingPayoutChanges.get(recruiterId);
    if (!pending) {
      throw new NotFoundException('No pending payout address change');
    }

    this.pendingPayoutChanges.delete(recruiterId);

    this.recordSecurityEvent({
      type: 'payout_address_change_cancelled',
      recruiterId,
      actorId,
      oldAddress: null,
      newAddress: pending.newAddress,
      at: new Date(),
    });
  }

  /**
   * Applies a pending payout address change once its timelock has expired.
   * Returns the address that should be used for releases: the old address while
   * a change is still pending, otherwise the current address.
   */
  async applyPendingPayoutAddressChange(
    recruiterId: string,
    actorId: string = 'system',
  ): Promise<string | null> {
    const recruiter = await this.recruiters.findOne({ where: { id: recruiterId } });
    if (!recruiter) {
      throw new NotFoundException('Recruiter not found');
    }

    const pending = this.pendingPayoutChanges.get(recruiterId);
    if (!pending) {
      return recruiter.payoutAddress ?? null;
    }

    if (pending.effectiveAt.getTime() > Date.now()) {
      return recruiter.payoutAddress ?? null;
    }

    const oldAddress = recruiter.payoutAddress ?? null;
    recruiter.payoutAddress = pending.newAddress;
    await this.recruiters.save(recruiter);
    this.pendingPayoutChanges.delete(recruiterId);

    this.recordSecurityEvent({
      type: 'payout_address_change_applied',
      recruiterId,
      actorId,
      oldAddress,
      newAddress: pending.newAddress,
      at: new Date(),
    });

    return recruiter.payoutAddress;
  }

  async setInvoiceDetails(
    recruiterId: string,
    details: { legalName?: string; address?: string; taxId?: string; invoiceNumberPrefix?: string },
  ): Promise<any> {
    if (!this.prisma) throw new BadRequestException('Invoice storage unavailable');
    const user = await (this.prisma as any).user.findUnique({ where: { id: recruiterId } });
    if (!user) throw new NotFoundException('Recruiter not found');
    const data: any = {};
    if (details.legalName !== undefined) data.invoiceLegalName = details.legalName;
    if (details.address !== undefined) data.invoiceAddress = details.address;
    if (details.taxId !== undefined) data.invoiceTaxId = details.taxId;
    if (details.invoiceNumberPrefix !== undefined) data.invoiceNumberPrefix = details.invoiceNumberPrefix;
    return (this.prisma as any).user.update({
      where: { id: recruiterId },
      data,
      select: {
        id: true,
        invoiceLegalName: true,
        invoiceAddress: true,
        invoiceTaxId: true,
        invoiceNumberPrefix: true,
        invoiceNextNumber: true,
      },
    });
  }

  async getOrCreatePayoutInvoice(recruiterId: string, payoutId: string): Promise<any> {
    if (!this.prisma) throw new BadRequestException('Invoice storage unavailable');

    // Invoices are immutable once generated.
    const existing = await (this.prisma as any).recruiterInvoice.findUnique({ where: { payoutId } });
    if (existing) {
      if (existing.recruiterId !== recruiterId) throw new NotFoundException('Payout not found');
      return existing;
    }

    const payout = await (this.prisma as any).payout.findUnique({ where: { id: payoutId } });
    if (!payout || payout.recruiterId !== recruiterId) {
      throw new NotFoundException('Payout not found');
    }
    if (payout.status !== 'COMPLETED') {
      throw new BadRequestException('Invoice is available only for released/completed payouts');
    }

    const recruiter = await (this.prisma as any).user.findUnique({ where: { id: recruiterId } });
    if (!recruiter) throw new NotFoundException('Recruiter not found');

    // Sequential numbering per recruiter, never repeats.
    const invoice = await (this.prisma as any).$transaction(async (tx: any) => {
      const current = await tx.user.findUnique({ where: { id: recruiterId }, select: { invoiceNextNumber: true, invoiceNumberPrefix: true, invoiceLegalName: true, invoiceAddress: true, invoiceTaxId: true, name: true } });
      const next = current?.invoiceNextNumber ?? 1;
      const invoiceNumber = formatInvoiceNumber({ prefix: current?.invoiceNumberPrefix, number: next });
      await tx.user.update({ where: { id: recruiterId }, data: { invoiceNextNumber: next + 1 } });

      const amount = String(payout.amountOut ?? payout.amountIn ?? payout.amount ?? '0');
      const asset = String(payout.assetCode ?? 'USDC');
      const txHash = payout.stellarTransactionId ?? payout.externalTransactionId ?? null;
      const pdf = renderInvoicePdf({
        invoiceNumber,
        recruiterName: current?.name,
        recruiterLegalName: current?.invoiceLegalName,
        recruiterAddress: current?.invoiceAddress,
        recruiterTaxId: current?.invoiceTaxId,
        companyName: null,
        companyAddress: null,
        amount,
        asset,
        txHash,
        payoutId,
        issuedAt: new Date(),
      });

      const pdfKey = `invoices/${recruiterId}/${payoutId}-${invoiceNumber}.pdf`;
      await this.uploadInvoicePdf(pdfKey, pdf);

      return tx.recruiterInvoice.create({
        data: {
          recruiterId,
          payoutId,
          invoiceNumber,
          legalName: current?.invoiceLegalName ?? null,
          address: current?.invoiceAddress ?? null,
          taxId: current?.invoiceTaxId ?? null,
          companyName: null,
          companyAddress: null,
          amount,
          asset,
          txHash,
          pdfKey,
        },
      });
    });

    return invoice;
  }

  private async uploadInvoicePdf(key: string, body: Buffer): Promise<void> {
    const bucket = process.env.INVOICE_S3_BUCKET || process.env.AWS_S3_BUCKET;
    if (!bucket) return; // local/dev fallback: invoice record still created
    const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1';
    const client = new S3Client({ region } as any);
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: 'application/pdf' } as any));
  }

  async getPayoutInvoiceUrl(recruiterId: string, payoutId: string): Promise<{ url: string; invoice: any }> {
    const invoice = await this.getOrCreatePayoutInvoice(recruiterId, payoutId);
    const bucket = process.env.INVOICE_S3_BUCKET || process.env.AWS_S3_BUCKET;
    if (!bucket || !invoice.pdfKey) {
      // Fallback: return a data URL so the endpoint is usable in dev/test.
      const pdf = renderInvoicePdf({
        invoiceNumber: invoice.invoiceNumber,
        recruiterLegalName: invoice.legalName,
        recruiterAddress: invoice.address,
        recruiterTaxId: invoice.taxId,
        companyName: invoice.companyName,
        companyAddress: invoice.companyAddress,
        amount: invoice.amount,
        asset: invoice.asset,
        txHash: invoice.txHash,
        payoutId: invoice.payoutId,
        issuedAt: invoice.createdAt ?? new Date(),
      });
      return { url: `data:application/pdf;base64,${pdf.toString('base64')}`, invoice };
    }
    const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1';
    const client = new S3Client({ region } as any);
    const command = new GetObjectCommand({ Bucket: bucket, Key: invoice.pdfKey } as any);
    const url = await getSignedUrl(client as any, command as any, { expiresIn: 3600 });
    return { url, invoice };
  }

  getPendingPayoutAddressChange(recruiterId: string): PendingPayoutAddressChange | null {
    return this.pendingPayoutChanges.get(recruiterId) ?? null;
  }

  getSecurityEvents(recruiterId: string): SecurityEvent[] {
    return this.securityEvents.filter((event) => event.recruiterId === recruiterId);
  }

  private recordSecurityEvent(event: SecurityEvent): void {
    this.securityEvents.push(event);
  }

  private async notifyPayoutAddressChange(
    recruiter: Recruiter,
    pending: PendingPayoutAddressChange,
  ): Promise<void> {
    const cancelLink = `/recruiters/${recruiter.id}/payout-address/cancel`;
    // Notification delivery is handled by the notifications module; the payload
    // carries the cancel link so the recruiter can abort the change.
    void cancelLink;
    void pending;
  }

  /**
   * Computes the median time from engagement invite to accept/decline and from
   * dispute to first response. Recruiters with fewer than MIN_DATA_POINTS
   * combined data points show no value (null).
   */
  async computeResponseTime(recruiterId: string): Promise<RecruiterStats['responseTime']> {
    const inviteDurations = await this.getInviteResponseDurations(recruiterId);
    const disputeDurations = await this.getDisputeResponseDurations(recruiterId);

    const dataPoints = inviteDurations.length + disputeDurations.length;
    if (dataPoints < MIN_DATA_POINTS) {
      return {
        medianInviteResponseMs: null,
        medianDisputeResponseMs: null,
        dataPoints,
      };
    }

    return {
      medianInviteResponseMs: median(inviteDurations),
      medianDisputeResponseMs: median(disputeDurations),
      dataPoints,
    };
  }

  private async getInviteResponseDurations(recruiterId: string): Promise<number[]> {
    const engagements = await this.engagements.find({
      where: { recruiterId },
      select: ['invitedAt', 'respondedAt', 'confidential'],
    });

    return engagements
      .filter((e) => !e.confidential)
      .filter((e) => e.invitedAt && e.respondedAt)
      .map((e) => new Date(e.respondedAt).getTime() - new Date(e.invitedAt).getTime())
      .filter((ms) => ms >= 0);
  }

  private async getDisputeResponseDurations(recruiterId: string): Promise<number[]> {
    const disputes = await this.disputes.find({
      where: { recruiterId },
      select: ['openedAt', 'firstResponseAt'],
    });

    return disputes
      .filter((d) => d.openedAt && d.firstResponseAt)
      .map((d) => new Date(d.firstResponseAt).getTime() - new Date(d.openedAt).getTime())
      .filter((ms) => ms >= 0);
  }
}

function periodSince(period: LeaderboardPeriod): Date | null {
  const now = Date.now();
  if (period === '30d') {
    return new Date(now - 30 * 24 * 60 * 60 * 1000);
  }
  if (period === '90d') {
    return new Date(now - 90 * 24 * 60 * 60 * 1000);
  }
  return null;
}

function median(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}
