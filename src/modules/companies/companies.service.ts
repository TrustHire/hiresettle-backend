import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CompanyRole } from '@prisma/client';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../common/prisma/prisma.service';
import { UpdateProofSlaSettingsDto } from './dto/proof-sla-settings.dto';
import { SetSpendingLimitDto } from './dto/spending-limit.dto';

const TRANSFER_TTL_DAYS = 7;
const REVIEW_EDIT_WINDOW_DAYS = 14;
const REVIEW_EDIT_WINDOW_MS = REVIEW_EDIT_WINDOW_DAYS * 24 * 60 * 60 * 1000;
const DEFAULT_REVIEW_PAGE_SIZE = 20;
const MAX_REVIEW_PAGE_SIZE = 100;

/** Default HireSettle branding used when a company has not configured its own. */
export const DEFAULT_EMAIL_BRANDING = {
  accentColor: '#1F2937',
  logoUrl: null as string | null,
} as const;

/** Strict 3- or 6-digit hex colour, e.g. #fff or #1F2937. */
const HEX_COLOR_REGEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/** Presigned URL lifetime for company logos embedded in emails (15 minutes). */
const LOGO_URL_TTL_SECONDS = 15 * 60;

export interface CompanyEmailBranding {
  accentColor: string;
  logoUrl: string | null;
}

@Injectable()
export class CompaniesService {
  private readonly logger = new Logger(CompaniesService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ── Issue #377: proof review SLA ──────────────────────────────────────────

  async getProofSlaSettings(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { proofSlaDays: true, proofSlaAction: true },
    });
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  async updateProofSlaSettings(userId: string, dto: UpdateProofSlaSettingsDto) {
    return this.prisma.user.update({
      where: { id: userId },
      data: {
        ...(dto.proofSlaDays !== undefined ? { proofSlaDays: dto.proofSlaDays } : {}),
        ...(dto.proofSlaAction !== undefined ? { proofSlaAction: dto.proofSlaAction } : {}),
      },
      select: { proofSlaDays: true, proofSlaAction: true },
    });
  }

  // ── Issue #360 ────────────────────────────────────────────────────────────

  /**
   * Step 1 — Current owner initiates a transfer to an existing member.
   *
   * Business rules:
   *  - Only the OWNER can initiate (enforced by CompanyRoleGuard on the controller).
   *  - `newOwnerId` must already be a CompanyMember of this company.
   *  - At most one pending transfer per company at a time; the old one is cancelled first.
   */
  async initiateTransfer(currentOwnerId: string, newOwnerId: string) {
    if (currentOwnerId === newOwnerId) {
      throw new BadRequestException('You cannot transfer ownership to yourself');
    }

    // Resolve the company: for single-user owners there is no CompanyMember row,
    // so companyId = currentOwnerId (the owner's own User.id is the company anchor).
    const companyId = await this.resolveCompanyId(currentOwnerId);

    // Verify new owner is an existing member of this company
    const membership = await this.prisma.companyMember.findUnique({
      where: { companyId_memberId: { companyId, memberId: newOwnerId } },
    });

    if (!membership) {
      throw new BadRequestException(
        'The proposed new owner is not a member of your company. ' +
          'Invite them first via POST /team-invites.',
      );
    }

    // Cancel any existing pending transfer for this company
    await this.prisma.ownershipTransfer.updateMany({
      where: { companyId, acceptedAt: null, cancelledAt: null },
      data: { cancelledAt: new Date() },
    });

    const expiresAt = new Date(Date.now() + TRANSFER_TTL_DAYS * 24 * 60 * 60 * 1000);

    const transfer = await this.prisma.ownershipTransfer.create({
      data: {
        id: randomBytes(16).toString('hex'),
        companyId,
        fromOwnerId: currentOwnerId,
        toMemberId: newOwnerId,
        expiresAt,
      },
    });

    this.logger.log(
      `Ownership transfer initiated: company=${companyId} from=${currentOwnerId} to=${newOwnerId}`,
    );

    return {
      transferId: transfer.id,
      newOwnerId,
      expiresAt: transfer.expiresAt,
      message:
        'Transfer initiated. The new owner must accept via POST /companies/transfer-ownership/accept.',
    };
  }

  /**
   * Step 2 — Proposed new owner accepts the pending transfer.
   *
   * Atomically:
   *  1. Mark the transfer as accepted.
   *  2. Upsert the old owner's CompanyMember row → MEMBER.
   *  3. Update the new owner's CompanyMember row → OWNER.
   *  4. Write an AuditLog entry.
   */
  async acceptTransfer(acceptingUserId: string) {
    // Find the pending transfer addressed to this user
    const transfer = await this.prisma.ownershipTransfer.findFirst({
      where: {
        toMemberId: acceptingUserId,
        acceptedAt: null,
        cancelledAt: null,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!transfer) {
      throw new NotFoundException(
        'No pending ownership transfer found for your account',
      );
    }

    if (transfer.expiresAt < new Date()) {
      throw new BadRequestException(
        'This ownership transfer has expired. The current owner must initiate a new one.',
      );
    }

    const { companyId, fromOwnerId, toMemberId } = transfer;

    await this.prisma.$transaction(async (tx) => {
      // 1. Consume the transfer record
      await tx.ownershipTransfer.update({
        where: { id: transfer.id },
        data: { acceptedAt: new Date() },
      });

      // 2. Demote the old owner → MEMBER
      //    Use upsert: single-user companies have no CompanyMember row yet.
      await tx.companyMember.upsert({
        where: { companyId_memberId: { companyId, memberId: fromOwnerId } },
        update: { companyRole: CompanyRole.MEMBER },
        create: {
          companyId,
          memberId: fromOwnerId,
          companyRole: CompanyRole.MEMBER,
        },
      });

      // 3. Promote the new owner → OWNER
      await tx.companyMember.update({
        where: { companyId_memberId: { companyId, memberId: toMemberId } },
        data: { companyRole: CompanyRole.OWNER },
      });

      // 4. Audit log
      await tx.auditLog.create({
        data: {
          entityType: 'CompanyMember',
          entityId: companyId,
          action: 'OWNERSHIP_TRANSFER',
          oldValue: fromOwnerId,
          newValue: toMemberId,
          reason: 'Ownership transfer accepted by new owner',
          changedBy: acceptingUserId,
        },
      });
    });

    this.logger.log(
      `Ownership transfer accepted: company=${companyId} oldOwner=${fromOwnerId} newOwner=${toMemberId}`,
    );

    return {
      message: 'Ownership transfer complete. You are now the company owner.',
      companyId,
      previousOwnerId: fromOwnerId,
      newOwnerId: toMemberId,
    };
  }

  /**
   * Cancel a pending ownership transfer.
   * Only the current owner (who initiated it) can cancel.
   */
  async cancelTransfer(currentOwnerId: string) {
    const companyId = await this.resolveCompanyId(currentOwnerId);

    const transfer = await this.prisma.ownershipTransfer.findFirst({
      where: { companyId, fromOwnerId: currentOwnerId, acceptedAt: null, cancelledAt: null },
    });

    if (!transfer) {
      throw new NotFoundException('No pending ownership transfer to cancel');
    }

    await this.prisma.ownershipTransfer.update({
      where: { id: transfer.id },
      data: { cancelledAt: new Date() },
    });

    return { message: 'Ownership transfer cancelled.' };
  }

  /**
   * Get the current pending transfer for the owner's company.
   */
  async getPendingTransfer(currentOwnerId: string) {
    const companyId = await this.resolveCompanyId(currentOwnerId);

    const transfer = await this.prisma.ownershipTransfer.findFirst({
      where: { companyId, acceptedAt: null, cancelledAt: null },
      orderBy: { createdAt: 'desc' },
    });

    if (!transfer) {
      return { pending: false };
    }

    return {
      pending: true,
      transferId: transfer.id,
      fromOwnerId: transfer.fromOwnerId,
      toMemberId: transfer.toMemberId,
      expiresAt: transfer.expiresAt,
      createdAt: transfer.createdAt,
    };
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  /**
   * Resolve the logical company ID for a user.
   *
   * Design note: `CompanyMember.companyId` references the company *owner's* User.id.
   * For the original single-user owner there is no CompanyMember row; the owner IS the
   * company, so companyId == their own userId.
   *
   * For sub-users who were invited (and later promoted to owner), they have a
   * CompanyMember row where `memberId = userId` — we read `companyId` from there.
   */
  private async resolveCompanyId(userId: string): Promise<string> {
    // Check if this user is a member of another company (promoted from member)
    const membership = await this.prisma.companyMember.findFirst({
      where: { memberId: userId },
      select: { companyId: true },
    });

    if (membership) {
      return membership.companyId;
    }

    // Original owner: companyId == their own userId
    return userId;
  }

  // ----------------------------------------------------------
  // COMPANY ENGAGEMENT STATS (#374)
  // ----------------------------------------------------------

  async getEngagementStats(
    userId: string,
    dateFrom?: string,
    dateTo?: string,
  ) {
    const companyId = await this.resolveCompanyId(userId);

    // Build date filter
    const dateFilter: any = {};
    if (dateFrom) dateFilter.gte = new Date(dateFrom);
    if (dateTo) dateFilter.lte = new Date(dateTo);

    const whereClause: any = {
      companyId,
      ...(Object.keys(dateFilter).length > 0 ? { createdAt: dateFilter } : {}),
    };

    // Fetch all engagements matching the criteria
    const engagements = await this.prisma.engagement.findMany({
      where: whereClause,
      select: {
        id: true,
        status: true,
        totalAmount: true,
        releasedAmount: true,
        costCenterId: true,
        costCenter: { select: { id: true, code: true, name: true, budget: true } },
        createdAt: true,
        updatedAt: true,
      },
    });

    // Calculate stats
    const totalEngagements = engagements.length;
    const byStatus: Record<string, number> = {
      ACTIVE: 0,
      COMPLETED: 0,
      CANCELLED: 0,
      PENDING_ACCEPTANCE: 0,
      REPLACEMENT_REQUESTED: 0,
      ACCOUNT_MERGED: 0,
    };

    let totalEscrowed = BigInt(0);
    let totalReleased = BigInt(0);
    let completedEngagements = 0;
    let totalCompletionDays = 0;

    for (const eng of engagements) {
      byStatus[eng.status] = (byStatus[eng.status] || 0) + 1;
      totalEscrowed += eng.totalAmount;
      totalReleased += eng.releasedAmount;

      if (eng.status === 'COMPLETED') {
        completedEngagements++;
        const daysToComplete = Math.floor(
          (eng.updatedAt.getTime() - eng.createdAt.getTime()) / (1000 * 60 * 60 * 24)
        );
        totalCompletionDays += daysToComplete;
      }
    }

    const avgTimeToPlacement = completedEngagements > 0 
      ? Math.round((totalCompletionDays / completedEngagements) * 10) / 10
      : 0;

    // Breakdown of spend by cost center (#547)
    const byCostCenter = new Map<
      string,
      { costCenterId: string | null; code: string | null; name: string | null; budget: string | null; spent: bigint; count: number }
    >();
    for (const eng of engagements as any[]) {
      const key = eng.costCenterId ?? '__unassigned__';
      const existing = byCostCenter.get(key) ?? {
        costCenterId: eng.costCenterId ?? null,
        code: eng.costCenter?.code ?? null,
        name: eng.costCenter?.name ?? null,
        budget: eng.costCenter?.budget != null ? eng.costCenter.budget.toString() : null,
        spent: 0n,
        count: 0,
      };
      existing.spent += eng.totalAmount;
      existing.count += 1;
      byCostCenter.set(key, existing);
    }

    const costCenterBreakdown = Array.from(byCostCenter.values()).map((entry) => ({
      costCenterId: entry.costCenterId,
      code: entry.code,
      name: entry.name,
      budget: entry.budget,
      totalSpent: entry.spent.toString(),
      engagementCount: entry.count,
    }));

    return {
      totalEngagements,
      byStatus,
      totalEscrowed: totalEscrowed.toString(),
      totalReleased: totalReleased.toString(),
      avgTimeToPlacement,
      costCenterBreakdown,
      ...(dateFrom ? { dateFrom: new Date(dateFrom).toISOString() } : {}),
      ...(dateTo ? { dateTo: new Date(dateTo).toISOString() } : {}),
      generatedAt: new Date().toISOString(),
    };
  }

  // ── Issue #620: company branding for notification emails ──────────────────

  /**
   * Read the branding configured on the company profile.
   * Returns null values when unset so callers can fall back to defaults.
   */
  async getCompanyBranding(userId: string) {
    const companyId = await this.resolveCompanyId(userId);

    const company = await this.prisma.user.findUnique({
      where: { id: companyId },
      select: { companyLogoUrl: true, companyAccentColor: true },
    });
    if (!company) throw new NotFoundException('Company not found');

    return {
      companyId,
      logoUrl: company.companyLogoUrl ?? null,
      accentColor: company.companyAccentColor ?? null,
    };
  }

  /**
   * Update the company profile branding. The accent colour must be a valid
   * hex value; pass `null` to clear it and fall back to the default.
   */
  async updateCompanyBranding(
    userId: string,
    dto: { logoUrl?: string | null; accentColor?: string | null },
  ) {
    const companyId = await this.resolveCompanyId(userId);

    if (dto.accentColor !== undefined && dto.accentColor !== null) {
      if (!HEX_COLOR_REGEX.test(dto.accentColor)) {
        throw new BadRequestException(
          'accentColor must be a hex colour such as #1F2937 or #fff',
        );
      }
    }

    if (dto.logoUrl !== undefined && dto.logoUrl !== null) {
      if (typeof dto.logoUrl !== 'string' || dto.logoUrl.trim().length === 0) {
        throw new BadRequestException('logoUrl must be a non-empty string or null');
      }
    }

    const updated = await this.prisma.user.update({
      where: { id: companyId },
      data: {
        ...(dto.logoUrl !== undefined ? { companyLogoUrl: dto.logoUrl } : {}),
        ...(dto.accentColor !== undefined
          ? {
              companyAccentColor:
                dto.accentColor === null ? null : dto.accentColor.toUpperCase(),
            }
          : {}),
      },
      select: { companyLogoUrl: true, companyAccentColor: true },
    });

    return {
      companyId,
      logoUrl: updated.companyLogoUrl ?? null,
      accentColor: updated.companyAccentColor ?? null,
    };
  }

  /**
   * Resolve the branding to use for an engagement-related notification email.
   *
   * - The logo is never inlined: it is resolved to a short-lived presigned URL
   *   (or a CDN URL when the stored value is already absolute).
   * - Any unset or invalid value falls back to the HireSettle defaults.
   */
  async resolveEmailBranding(companyId: string): Promise<CompanyEmailBranding> {
    const company = await this.prisma.user.findUnique({
      where: { id: companyId },
      select: { companyLogoUrl: true, companyAccentColor: true },
    });

    const storedColor = company?.companyAccentColor ?? null;
    const accentColor =
      storedColor && HEX_COLOR_REGEX.test(storedColor)
        ? storedColor.toUpperCase()
        : DEFAULT_EMAIL_BRANDING.accentColor;

    const logoUrl = await this.resolveLogoUrl(company?.companyLogoUrl ?? null);

    return { accentColor, logoUrl };
  }

  /**
   * Turn a stored logo reference into a URL safe to embed in an email.
   * Absolute http(s) URLs (CDN) are returned as-is; storage keys are signed.
   */
  private async resolveLogoUrl(stored: string | null): Promise<string | null> {
    if (!stored) return DEFAULT_EMAIL_BRANDING.logoUrl;

    if (/^https?:\/\//i.test(stored)) {
      return stored;
    }

    const signer = (this.prisma as any).s3Presign;
    if (!signer || typeof signer.getSignedUrl !== 'function') {
      this.logger.warn(
        'No presigner configured; falling back to default email branding logo',
      );
      return DEFAULT_EMAIL_BRANDING.logoUrl;
    }

    try {
      return await signer.getSignedUrl(stored, LOGO_URL_TTL_SECONDS);
    } catch (err) {
      this.logger.warn(
        `Failed to presign company logo (${stored}): ${(err as Error).message}`,
      );
      return DEFAULT_EMAIL_BRANDING.logoUrl;
    }
  }

  // ── Issue #479: per-member spending limits ────────────────────────────────

  /**
   * Set (or clear) the spending limit for a company member.
   * Only the company owner may call this.
   */
  async setMemberSpendingLimit(
    companyOwnerId: string,
    memberId: string,
    dto: SetSpendingLimitDto,
  ) {
    const companyId = await this.resolveCompanyId(companyOwnerId);

    const membership = await this.prisma.companyMember.findUnique({
      where: { companyId_memberId: { companyId, memberId } },
    });
    if (!membership) {
      throw new NotFoundException('Member not found in this company');
    }

    return this.prisma.companyMember.update({
      where: { companyId_memberId: { companyId, memberId } },
      data: { spendingLimit: dto.spendingLimit ?? null },
      select: { memberId: true, spendingLimit: true },
    });
  }

  /**
   * Enforce the spending limit for a member when creating or funding an engagement.
   * `amountCents` is the new amount to be committed.
   * Throws ForbiddenException (403) if the limit would be exceeded.
   */
  async enforceSpendingLimit(
    companyOwnerId: string,
    memberId: string,
    amountCents: number,
  ): Promise<void> {
    const companyId = await this.resolveCompanyId(companyOwnerId);

    const membership = await this.prisma.companyMember.findUnique({
      where: { companyId_memberId: { companyId, memberId } },
      select: { spendingLimit: true },
    });

    if (!membership || membership.spendingLimit === null) {
      // No cap configured — allow.
      return;
    }

    // Sum all non-cancelled engagement amounts funded by this member.
    const aggregate = await this.prisma.engagement.aggregate({
      where: {
        clientId: memberId,
        status: { not: 'CANCELLED' },
      },
      _sum: { totalAmount: true },
    });

    const alreadySpent = Number(aggregate._sum.totalAmount ?? 0);
    if (alreadySpent + amountCents > membership.spendingLimit) {
      throw new ForbiddenException(
        `This action would exceed the member's spending limit of ${membership.spendingLimit} cents ` +
          `(already spent: ${alreadySpent}, requested: ${amountCents}).`,
      );
    }
  }

  // ── Issue #616: recruiter reviews of companies ────────────────────────────

  /**
   * Create a review of a company by the recruiter who worked on the engagement.
   *
   * Eligibility rules:
   *  - The engagement must exist and belong to the target company.
   *  - The caller must be the recruiter on that engagement.
   *  - The engagement must be COMPLETED.
   *  - Only one review per engagement (409 on duplicates).
   */
  async createCompanyReview(
    recruiterId: string,
    companyId: string,
    engagementId: string,
    rating: number,
    comment?: string,
  ) {
    this.assertValidRating(rating);

    const engagement = await this.prisma.engagement.findUnique({
      where: { id: engagementId },
      select: { id: true, companyId: true, recruiterId: true, status: true },
    });

    if (!engagement) {
      throw new NotFoundException('Engagement not found');
    }

    if (engagement.companyId !== companyId) {
      throw new BadRequestException('Engagement does not belong to this company');
    }

    if (engagement.recruiterId !== recruiterId) {
      throw new ForbiddenException('Only the recruiter on this engagement can review the company');
    }

    if (engagement.status !== 'COMPLETED') {
      throw new BadRequestException(
        'You can only review a company after the engagement is COMPLETED',
      );
    }

    const existing = await this.prisma.companyReview.findUnique({
      where: { engagementId },
      select: { id: true },
    });

    if (existing) {
      throw new ConflictException('This engagement has already been reviewed');
    }

    return this.prisma.companyReview.create({
      data: {
        companyId,
        engagementId,
        recruiterId,
        rating,
        comment: comment ?? null,
      },
    });
  }

  /**
   * Update a review. Only the author may edit, and only within 14 days of creation.
   */
  async updateCompanyReview(
    recruiterId: string,
    reviewId: string,
    rating?: number,
    comment?: string,
  ) {
    if (rating !== undefined) {
      this.assertValidRating(rating);
    }

    const review = await this.prisma.companyReview.findUnique({
      where: { id: reviewId },
      select: { id: true, recruiterId: true, createdAt: true },
    });

    if (!review) {
      throw new NotFoundException('Review not found');
    }

    if (review.recruiterId !== recruiterId) {
      throw new ForbiddenException('You can only edit your own review');
    }

    if (Date.now() - review.createdAt.getTime() > REVIEW_EDIT_WINDOW_MS) {
      throw new ForbiddenException(
        `Reviews can only be edited within ${REVIEW_EDIT_WINDOW_DAYS} days of creation`,
      );
    }

    return this.prisma.companyReview.update({
      where: { id: reviewId },
      data: {
        ...(rating !== undefined ? { rating } : {}),
        ...(comment !== undefined ? { comment } : {}),
      },
    });
  }

  /**
   * Post the company's single public reply to a review.
   */
  async replyToCompanyReview(companyOwnerId: string, reviewId: string, reply: string) {
    const companyId = await this.resolveCompanyId(companyOwnerId);

    const review = await this.prisma.companyReview.findUnique({
      where: { id: reviewId },
      select: { id: true, companyId: true, companyReply: true },
    });

    if (!review) {
      throw new NotFoundException('Review not found');
    }

    if (review.companyId !== companyId) {
      throw new ForbiddenException('You can only reply to reviews of your own company');
    }

    if (review.companyReply) {
      throw new ConflictException('This review already has a company reply');
    }

    return this.prisma.companyReview.update({
      where: { id: reviewId },
      data: { companyReply: reply, companyRepliedAt: new Date() },
    });
  }

  /**
   * Admin moderation: hide or unhide a review.
   */
  async setCompanyReviewHidden(reviewId: string, hidden: boolean, adminId: string) {
    const review = await this.prisma.companyReview.findUnique({
      where: { id: reviewId },
      select: { id: true },
    });

    if (!review) {
      throw new NotFoundException('Review not found');
    }

    const updated = await this.prisma.companyReview.update({
      where: { id: reviewId },
      data: { hidden, hiddenAt: hidden ? new Date() : null, hiddenBy: hidden ? adminId : null },
    });

    this.logger.log(
      `Company review ${reviewId} ${hidden ? 'hidden' : 'unhidden'} by admin ${adminId}`,
    );

    return updated;
  }

  /**
   * List visible reviews for a company with pagination and the average rating.
   */
  async listCompanyReviews(companyId: string, page = 1, pageSize = DEFAULT_REVIEW_PAGE_SIZE) {
    const safePage = Math.max(1, Math.floor(page) || 1);
    const safePageSize = Math.min(
      MAX_REVIEW_PAGE_SIZE,
      Math.max(1, Math.floor(pageSize) || DEFAULT_REVIEW_PAGE_SIZE),
    );

    const where = { companyId, hidden: false };

    const [items, total, aggregate] = await Promise.all([
      this.prisma.companyReview.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (safePage - 1) * safePageSize,
        take: safePageSize,
      }),
      this.prisma.companyReview.count({ where }),
      this.prisma.companyReview.aggregate({
        where,
        _avg: { rating: true },
        _count: { rating: true },
      }),
    ]);

    const averageRating =
      aggregate._avg.rating != null ? Math.round(aggregate._avg.rating * 10) / 10 : 0;

    return {
      items,
      total,
      page: safePage,
      pageSize: safePageSize,
      averageRating,
      reviewCount: aggregate._count.rating ?? 0,
    };
  }

  /**
   * Average rating and review count for a company (visible reviews only).
   */
  async getCompanyRatingSummary(companyId: string) {
    const aggregate = await this.prisma.companyReview.aggregate({
      where: { companyId, hidden: false },
      _avg: { rating: true },
      _count: { rating: true },
    });

    return {
      averageRating:
        aggregate._avg.rating != null ? Math.round(aggregate._avg.rating * 10) / 10 : 0,
      reviewCount: aggregate._count.rating ?? 0,
    };
  }

  private assertValidRating(rating: number): void {
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new BadRequestException('Rating must be an integer between 1 and 5');
    }
  }
}
