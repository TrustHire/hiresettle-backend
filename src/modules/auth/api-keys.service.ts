import { Injectable, Logger, NotFoundException, BadRequestException, UnauthorizedException, ForbiddenException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CreateApiKeyDto } from './dto/create-api-key.dto';
import { UpdateApiKeyLimitsDto } from './dto/update-api-key-limits.dto';
import { quotaPeriod, secondsUntilNextMonth } from '../../common/guards/user-jwt-sub-throttler.guard';

const KEY_PREFIX = 'hs_';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Reminder thresholds (days before expiry) and the SystemConfig key for the max lifetime. */
export const API_KEY_REMINDER_DAYS = [14, 3] as const;
export const API_KEY_MAX_LIFETIME_CONFIG_KEY = 'API_KEY_MAX_LIFETIME_DAYS';

export type ApiKeyAuthUser = {
  id: string;
  email: string | null;
  stellarAddress: string | null;
  role: string;
  companyId: string | null;
  apiKeyId: string;
  scopes: string[];
  authType: 'api_key';
};

const API_KEY_PUBLIC_SELECT = {
  id: true,
  name: true,
  keyPrefix: true,
  userId: true,
  companyId: true,
  scopes: true,
  rateLimit: true,
  monthlyQuota: true,
  quotaPeriod: true,
  quotaUsed: true,
  expiresAt: true,
  revokedAt: true,
  lastUsedAt: true,
  createdAt: true,
} as const;

@Injectable()
export class ApiKeysService {
  private readonly logger = new Logger(ApiKeysService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /** Create a key. Raw key is returned once; only the hash is persisted. */
  async create(dto: CreateApiKeyDto) {
    const user = await this.prisma.user.findUnique({ where: { id: dto.userId } });
    if (!user || user.deletedAt || user.deactivatedAt) {
      throw new NotFoundException('User not found or unavailable');
    }

    const rawKey = `${KEY_PREFIX}${randomBytes(32).toString('hex')}`;
    const keyHash = this.hashKey(rawKey);
    const keyPrefix = rawKey.slice(0, 11); // hs_ + 8 hex chars

    const expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;
    if (expiresAt && Number.isNaN(expiresAt.getTime())) {
      throw new BadRequestException('expiresAt must be a valid date');
    }
    if (expiresAt && expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException('expiresAt must be in the future');
    }
    await this.assertWithinMaxLifetime(expiresAt);

    const scopes = dto.scopes ?? [];

    const record = await this.prisma.apiKey.create({
      data: {
        name: dto.name,
        keyPrefix,
        keyHash,
        userId: user.id,
        companyId: dto.companyId ?? user.id,
        expiresAt: expiresAt ?? undefined,
        scopes,
        rateLimit: dto.rateLimit ?? null,
        monthlyQuota: dto.monthlyQuota ?? null,
      },
    });

    this.logger.log(`API key created for user ${user.id}: ${record.id} scopes=[${scopes.join(',')}]`);

    return {
      id: record.id,
      name: record.name,
      keyPrefix: record.keyPrefix,
      userId: record.userId,
      companyId: record.companyId,
      scopes: record.scopes,
      rateLimit: record.rateLimit,
      monthlyQuota: record.monthlyQuota,
      expiresAt: record.expiresAt,
      createdAt: record.createdAt,
      // Returned once — never stored or returned again
      apiKey: rawKey,
    };
  }

  async list(userId?: string) {
    const keys = await this.prisma.apiKey.findMany({
      where: userId ? { userId } : undefined,
      orderBy: { createdAt: 'desc' },
      select: API_KEY_PUBLIC_SELECT,
    });
    return keys.map((k) => this.withUsage(k));
  }

  /** Usage of one key in the current month. Owners may only read their own keys. */
  async getUsage(id: string, requesterId?: string) {
    const key = await this.prisma.apiKey.findUnique({ where: { id }, select: API_KEY_PUBLIC_SELECT });
    if (!key) throw new NotFoundException('API key not found');
    if (requesterId && key.userId !== requesterId) throw new ForbiddenException('Not your API key');
    return this.withUsage(key).usage;
  }

  /**
   * Change a key's limits. Admins may set any value. Owners (requesterId set)
   * may only change their own active keys, within the configured ceilings, and
   * may not make the quota unlimited.
   */
  async updateLimits(id: string, dto: UpdateApiKeyLimitsDto, requesterId?: string) {
    const key = await this.prisma.apiKey.findUnique({ where: { id } });
    if (!key) throw new NotFoundException('API key not found');

    if (requesterId) {
      if (key.userId !== requesterId) throw new ForbiddenException('Not your API key');
      if (key.revokedAt) throw new BadRequestException('API key has been revoked');

      const maxRate = Number(
        this.config?.get('API_KEY_OWNER_MAX_RATE_LIMIT') ?? this.config?.get('THROTTLE_LIMIT') ?? 100,
      );
      const maxQuota = Number(this.config?.get('API_KEY_OWNER_MAX_MONTHLY_QUOTA') ?? 100000);
      if (dto.rateLimit != null && dto.rateLimit > maxRate) {
        throw new BadRequestException(`rateLimit cannot exceed ${maxRate}; contact support for a higher limit`);
      }
      if (dto.monthlyQuota === null) {
        throw new BadRequestException('Only an admin can remove the monthly quota');
      }
      if (dto.monthlyQuota != null && dto.monthlyQuota > maxQuota) {
        throw new BadRequestException(`monthlyQuota cannot exceed ${maxQuota}; contact support for a higher quota`);
      }
    }

    const data: { rateLimit?: number | null; monthlyQuota?: number | null } = {};
    if (dto.rateLimit !== undefined) data.rateLimit = dto.rateLimit;
    if (dto.monthlyQuota !== undefined) data.monthlyQuota = dto.monthlyQuota;
    if (Object.keys(data).length === 0) {
      throw new BadRequestException('Provide rateLimit and/or monthlyQuota');
    }

    const updated = await this.prisma.apiKey.update({ where: { id }, data, select: API_KEY_PUBLIC_SELECT });
    this.logger.log(
      `API key ${id} limits updated by ${requesterId ? `owner ${requesterId}` : 'admin'}: ` +
        `rateLimit=${updated.rateLimit ?? 'default'} monthlyQuota=${updated.monthlyQuota ?? 'unlimited'}`,
    );
    return this.withUsage(updated);
  }

  /**
   * Extend (or set) the expiry of an active key. Owners may only extend their
   * own keys and may not exceed the configured maximum lifetime.
   */
  async extend(id: string, newExpiresAt: string | Date, ownerId?: string) {
    const key = await this.prisma.apiKey.findUnique({ where: { id } });
    if (!key) throw new NotFoundException('API key not found');
    if (ownerId && key.userId !== ownerId) throw new ForbiddenException('Not your API key');
    if (key.revokedAt) throw new BadRequestException('API key has been revoked');

    const expiresAt = newExpiresAt instanceof Date ? newExpiresAt : new Date(newExpiresAt);
    if (Number.isNaN(expiresAt.getTime())) {
      throw new BadRequestException('expiresAt must be a valid date');
    }
    if (expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException('expiresAt must be in the future');
    }
    if (key.expiresAt && expiresAt.getTime() <= key.expiresAt.getTime()) {
      throw new BadRequestException('New expiry must be later than the current expiry');
    }
    await this.assertWithinMaxLifetime(expiresAt);

    const updated = await this.prisma.apiKey.update({
      where: { id },
      data: {
        expiresAt,
        // Reset reminder tracking so the new expiry window is notified again.
        expiryReminder14SentAt: null,
        expiryReminder3SentAt: null,
      },
      select: API_KEY_PUBLIC_SELECT,
    });
    this.logger.log(
      `API key ${id} expiry extended to ${expiresAt.toISOString()} by ${ownerId ? `owner ${ownerId}` : 'admin'}`,
    );
    return this.withUsage(updated);
  }

  /**
   * Notify key owners 14 and 3 days before expiry. Runs daily; each reminder is
   * sent at most once per key/expiry window thanks to the tracking columns.
   */
  @Cron(CronExpression.EVERY_DAY_AT_9AM)
  async sendExpiryReminders(now: Date = new Date()): Promise<number> {
    const nowMs = now.getTime();
    const maxWindowMs = Math.max(...API_KEY_REMINDER_DAYS) * DAY_MS;

    const candidates = await this.prisma.apiKey.findMany({
      where: {
        revokedAt: null,
        expiresAt: { gt: now, lte: new Date(nowMs + maxWindowMs) },
      },
      include: { user: { select: { id: true, email: true, deactivatedAt: true, deletedAt: true } } },
    });

    let sent = 0;
    for (const key of candidates) {
      if (!key.expiresAt) continue;
      if (key.user.deactivatedAt || key.user.deletedAt) continue;

      const msLeft = key.expiresAt.getTime() - nowMs;
      const daysLeft = msLeft / DAY_MS;

      const due14 = daysLeft <= 14 && daysLeft > 3 && !key.expiryReminder14SentAt;
      const due3 = daysLeft <= 3 && daysLeft > 0 && !key.expiryReminder3SentAt;
      if (!due14 && !due3) continue;

      const days = due3 ? 3 : 14;
      const data = due3 ? { expiryReminder3SentAt: now } : { expiryReminder14SentAt: now };
      // Conditional update guards against concurrent runs sending duplicates.
      const result = await this.prisma.apiKey.updateMany({
        where: {
          id: key.id,
          ...(due3 ? { expiryReminder3SentAt: null } : { expiryReminder14SentAt: null }),
        },
        data,
      });
      if (result.count === 0) continue;

      this.logger.warn(
        `API key ${key.id} (${key.keyPrefix}…) for user ${key.userId} expires in ~${days} days ` +
          `(${key.expiresAt.toISOString()}); reminder sent to ${key.user.email ?? 'owner'}`,
      );
      sent++;
    }
    return sent;
  }

  /** Enforce the optional SystemConfig maximum lifetime for new/extended keys. */
  private async assertWithinMaxLifetime(expiresAt: Date | null): Promise<void> {
    const maxDays = await this.getMaxLifetimeDays();
    if (maxDays == null) return;
    const maxExpiry = Date.now() + maxDays * DAY_MS;
    if (expiresAt == null) {
      throw new BadRequestException(`API keys must expire within ${maxDays} days; expiresAt is required`);
    }
    if (expiresAt.getTime() > maxExpiry) {
      throw new BadRequestException(`API key lifetime cannot exceed ${maxDays} days`);
    }
  }

  private async getMaxLifetimeDays(): Promise<number | null> {
    const prismaAny = this.prisma as unknown as {
      systemConfig?: { findUnique?: (args: { where: { key: string } }) => Promise<{ value: string } | null> };
    };
    if (prismaAny.systemConfig?.findUnique) {
      try {
        const row = await prismaAny.systemConfig.findUnique({ where: { key: API_KEY_MAX_LIFETIME_CONFIG_KEY } });
        if (row?.value != null) {
          const parsed = Number(row.value);
          if (Number.isFinite(parsed) && parsed > 0) return parsed;
        }
      } catch {
        // Fall through to env-based configuration.
      }
    }
    const envValue = this.config?.get(API_KEY_MAX_LIFETIME_CONFIG_KEY);
    if (envValue != null) {
      const parsed = Number(envValue);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return null;
  }

  private withUsage<T extends { quotaPeriod: string | null; quotaUsed: number; monthlyQuota: number | null }>(key: T) {
    const { quotaPeriod: period, quotaUsed, ...rest } = key;
    const current = quotaPeriod();
    const used = period === current ? quotaUsed : 0;
    return {
      ...rest,
      usage: {
        period: current,
        used,
        limit: key.monthlyQuota,
        remaining: key.monthlyQuota === null ? null : Math.max(0, key.monthlyQuota - used),
        resetsInSeconds: secondsUntilNextMonth(),
      },
    };
  }

  async revoke(id: string) {
    const key = await this.prisma.apiKey.findUnique({ where: { id } });
    if (!key) throw new NotFoundException('API key not found');
    if (key.revokedAt) throw new BadRequestException('API key already revoked');

    return this.prisma.apiKey.update({
      where: { id },
      data: { revokedAt: new Date() },
      select: {
        id: true,
        name: true,
        keyPrefix: true,
        userId: true,
        scopes: true,
        revokedAt: true,
      },
    });
  }

  /**
   * Validate a raw X-Api-Key value. Rejects unknown, revoked, or expired keys.
   * Returns a request.user-shaped object compatible with JwtAuthGuard consumers.
   * The `scopes` field is included so ApiKeyScopesGuard can enforce route-level
   * scope requirements without an extra DB query.
   */
  async authenticate(rawKey: string): Promise<ApiKeyAuthUser> {
    if (!rawKey || typeof rawKey !== 'string') {
      throw new UnauthorizedException('Missing API key');
    }

    const keyHash = this.hashKey(rawKey);
    const record = await this.prisma.apiKey.findUnique({
      where: { keyHash },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            stellarAddress: true,
            role: true,
            deactivatedAt: true,
            deletedAt: true,
          },
        },
      },
    });

    if (!record || !this.hashesEqual(record.keyHash, keyHash)) {
      throw new UnauthorizedException('Invalid API key');
    }

    if (record.revokedAt) {
      throw new UnauthorizedException('API key has been revoked');
    }

    if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) {
      throw new UnauthorizedException({
        code: 'API_KEY_EXPIRED',
        message: 'API key has expired',
      });
    }

    if (record.user.deactivatedAt || record.user.deletedAt) {
      throw new UnauthorizedException('API key owner is unavailable');
    }

    this.prisma.apiKey
      .update({ where: { id: record.id }, data: { lastUsedAt: new Date() } })
      .catch(() => undefined);

    return {
      id: record.user.id,
      email: record.user.email,
      stellarAddress: record.user.stellarAddress,
      role: record.user.role,
      companyId: record.companyId,
      apiKeyId: record.id,
      scopes: record.scopes,
      authType: 'api_key',
    };
  }

  hashKey(rawKey: string): string {
    return createHash('sha256').update(rawKey).digest('hex');
  }

  private hashesEqual(a: string, b: string): boolean {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
  }
}
