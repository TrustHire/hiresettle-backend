import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Inject,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { EngagementStatus, MilestoneStatus, MilestoneKind, UserRole } from '@prisma/client';
import { SearchRecruitersDto } from './dto/search-recruiters.dto';
import { cursorPage } from '../../common/pagination/cursor-pagination';
import { RecruiterReviewsService } from './recruiter-reviews.service';

interface CurrentUser {
  id: string;
  stellarAddress?: string | null;
  role: string;
}

export const MAX_RECRUITER_ALERTS_PER_USER = 10;

export interface RecruiterAlertCriteria {
  search?: string;
  specialization?: string;
  region?: string;
}

export interface RecruiterAlertMatchResult {
  alertId: string;
  userId: string;
  matches: Array<{
    id: string;
    name: string | null;
    stellarAddress: string | null;
    avatarUrl: string | null;
    createdAt: Date;
  }>;
}

@Injectable()
export class RecruitersService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CACHE_MANAGER) private readonly cacheManager: Cache,
    private readonly reviewsService: RecruiterReviewsService,
  ) {}

  private buildRecruiterSearchWhere(
    criteria: RecruiterAlertCriteria = {},
  ): Prisma.UserWhereInput {
    const { search, specialization, region } = criteria;
    return {
      role: UserRole.RECRUITER,
      deactivatedAt: null,
      ...(search && search.trim()
        ? { name: { contains: search.trim(), mode: 'insensitive' } }
        : {}),
      ...(specialization && specialization.trim()
        ? { specializations: { has: specialization.trim() } }
        : {}),
      ...(region && region.trim()
        ? { region: { equals: region.trim(), mode: 'insensitive' } }
        : {}),
    };
  }

  async listRecruiters({ search, page = 1, limit = 20, cursor }: SearchRecruitersDto = {}) {
    const where: Prisma.UserWhereInput = this.buildRecruiterSearchWhere({ search });

    if (cursor) {
      const data = await this.prisma.user.findMany({
        where,
        select: {
          id: true,
          name: true,
          stellarAddress: true,
          avatarUrl: true,
          createdAt: true,
        },
        cursor: { id: cursor },
        skip: 1,
        take: limit + 1,
        orderBy: { name: 'asc' },
      });
      const pageResult = cursorPage(data, limit);
      return { data: pageResult.data, meta: { limit, nextCursor: pageResult.nextCursor } };
    }

    const [data, total] = await this.prisma.$transaction([
      this.prisma.user.findMany({
        where,
        select: {
          id: true,
          name: true,
          stellarAddress: true,
          avatarUrl: true,
          kycStatus: true,
          createdAt: true,
        },
        orderBy: { name: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.user.count({ where }),
    ]);

    const ratings = await this.reviewsService.getAverageRatings(data.map((r) => r.id));
    const withRatings = data.map((r) => ({
      ...r,
      averageRating: ratings.get(r.id) ?? null,
    }));

    return {
      data: withRatings,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getStats(user: CurrentUser) {
    if (!user.stellarAddress) {
      throw new NotFoundException('Recruiter not found');
    }

    const cacheKey = `recruiter-stats:${user.id}`;
    let stats = await this.cacheManager.get(cacheKey);
    if (stats) {
      return stats;
    }

    const recruiterAddress = user.stellarAddress;

    // Get all engagements for recruiter
    const engagements = await this.prisma.engagement.findMany({
      where: { recruiterAddress, archivedAt: null },
      include: { milestones: true },
    });

    // Calculate metrics
    const totalEngagements = engagements.length;
    const completedCount = engagements.filter(e => e.status === EngagementStatus.COMPLETED).length;

    let totalEarned = BigInt(0);
    let completedWithRetention = 0;
    let retentionSuccessCount = 0;

    const activeDisputesCount = engagements.filter(e =>
      e.milestones.some(m => m.status === MilestoneStatus.DISPUTED)
    ).length;

    for (const engagement of engagements) {
      totalEarned += engagement.releasedAmount;

      // Check if has any retention milestones
      const hasRetentionMilestones = engagement.milestones.some(m => m.kind === MilestoneKind.RETENTION);
      if (hasRetentionMilestones && engagement.status === EngagementStatus.COMPLETED) {
        completedWithRetention++;
        // Check if all retention milestones confirmed
        const allRetentionConfirmed = engagement.milestones
          .filter(m => m.kind === MilestoneKind.RETENTION)
          .every(m => m.status === MilestoneStatus.CONFIRMED);
        if (allRetentionConfirmed) {
          retentionSuccessCount++;
        }
      }
    }

    const averageRetentionRate = completedWithRetention > 0 ?
      Math.round((retentionSuccessCount / completedWithRetention) * 100) : 0;

    const averageRating = await this.reviewsService.getAverageRating(user.id);

    const result = {
      totalEngagements,
      completedCount,
      averageRetentionRate,
      averageRating,
      totalEarned: totalEarned.toString(),
      activeDisputes: activeDisputesCount,
    };

    await this.cacheManager.set(cacheKey, result, 300000); // 5 minutes in ms

    return result;
  }

  async getEngagements(user: CurrentUser, page = 1, limit = 20, cursor?: string) {
    if (!user.stellarAddress) {
      throw new NotFoundException('Recruiter not found');
    }

    const recruiterAddress = user.stellarAddress;

    const where = { recruiterAddress, archivedAt: null };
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

    const serializedEngagements = engagements.map(this.serializeEngagement);
    return {
      data: serializedEngagements,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  private serializeEngagement(engagement: any) {
    return {
      ...engagement,
      totalAmount: engagement.totalAmount?.toString(),
      releasedAmount: engagement.releasedAmount?.toString(),
      milestones: engagement.milestones?.map((m: any) => ({
        ...m,
        paymentReleased: m.paymentReleased?.toString() ?? null,
      })),
    };
  }

  async createAlert(user: CurrentUser, criteria: RecruiterAlertCriteria) {
    const existingCount = await this.prisma.savedRecruiterAlert.count({
      where: { userId: user.id },
    });
    if (existingCount >= MAX_RECRUITER_ALERTS_PER_USER) {
      throw new BadRequestException(
        `You can save at most ${MAX_RECRUITER_ALERTS_PER_USER} recruiter alerts`,
      );
    }

    const normalized: RecruiterAlertCriteria = {
      search: criteria.search?.trim() || undefined,
      specialization: criteria.specialization?.trim() || undefined,
      region: criteria.region?.trim() || undefined,
    };

    if (!normalized.search && !normalized.specialization && !normalized.region) {
      throw new BadRequestException('At least one search criterion is required');
    }

    return this.prisma.savedRecruiterAlert.create({
      data: {
        userId: user.id,
        criteria: normalized as unknown as Prisma.InputJsonValue,
        isPaused: false,
      },
    });
  }

  async listAlerts(user: CurrentUser) {
    return this.prisma.savedRecruiterAlert.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
    });
  }

  private async findOwnedAlert(user: CurrentUser, alertId: string) {
    const alert = await this.prisma.savedRecruiterAlert.findUnique({
      where: { id: alertId },
    });
    if (!alert) {
      throw new NotFoundException('Recruiter alert not found');
    }
    if (alert.userId !== user.id) {
      throw new ForbiddenException('You do not own this recruiter alert');
    }
    return alert;
  }

  async pauseAlert(user: CurrentUser, alertId: string, isPaused = true) {
    await this.findOwnedAlert(user, alertId);
    return this.prisma.savedRecruiterAlert.update({
      where: { id: alertId },
      data: { isPaused },
    });
  }

  async deleteAlert(user: CurrentUser, alertId: string) {
    await this.findOwnedAlert(user, alertId);
    await this.prisma.savedRecruiterAlert.delete({ where: { id: alertId } });
    return { deleted: true, id: alertId };
  }

  /**
   * Finds recruiters newly matching a single alert, de-duplicated against
   * previously recorded matches, and records the new matches so they are
   * reported only once per alert.
   */
  async findNewMatchesForAlert(alert: {
    id: string;
    userId: string;
    criteria: Prisma.JsonValue;
  }): Promise<RecruiterAlertMatchResult> {
    const criteria = (alert.criteria ?? {}) as RecruiterAlertCriteria;
    const where = this.buildRecruiterSearchWhere(criteria);

    const previouslyMatched = await this.prisma.savedRecruiterAlertMatch.findMany({
      where: { alertId: alert.id },
      select: { recruiterId: true },
    });
    const seenIds = new Set(previouslyMatched.map((m) => m.recruiterId));

    const candidates = await this.prisma.user.findMany({
      where,
      select: {
        id: true,
        name: true,
        stellarAddress: true,
        avatarUrl: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    const newMatches = candidates.filter((c) => !seenIds.has(c.id));
    if (newMatches.length === 0) {
      return { alertId: alert.id, userId: alert.userId, matches: [] };
    }

    await this.prisma.savedRecruiterAlertMatch.createMany({
      data: newMatches.map((m) => ({
        alertId: alert.id,
        recruiterId: m.id,
      })),
      skipDuplicates: true,
    });

    return { alertId: alert.id, userId: alert.userId, matches: newMatches };
  }

  /**
   * Runs matching for every active (non-paused) alert. Intended to be invoked
   * by the daily digest job.
   */
  async runAllActiveAlerts(): Promise<RecruiterAlertMatchResult[]> {
    const alerts = await this.prisma.savedRecruiterAlert.findMany({
      where: { isPaused: false },
    });

    const results: RecruiterAlertMatchResult[] = [];
    for (const alert of alerts) {
      const result = await this.findNewMatchesForAlert(alert);
      if (result.matches.length > 0) {
        results.push(result);
      }
    }
    return results;
  }
}
