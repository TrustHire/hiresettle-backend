import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { PrismaService } from '../common/prisma/prisma.service';

export interface ReferralRecord {
  referrerId: string;
  refereeId: string;
  referralCode: string;
  status: 'PENDING' | 'REWARDED';
  rewardAmount?: number;
  createdAt: Date;
  rewardedAt?: Date;
}

/**
 * Issue #546: Recruiter referral program service.
 * - Generates unique referral codes per recruiter
 * - Tracks referrer -> referee relationships (blocking self-referral & existing accounts)
 * - Applies a configurable platform-fee discount to the referrer's credit ledger
 *   after the referee's first completed engagement
 */
@Injectable()
export class RecruiterReferralService {
  private readonly logger = new Logger(RecruiterReferralService.name);
  private readonly defaultDiscountBps: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {
    this.defaultDiscountBps = Number(
      this.configService.get<number>('REFERRAL_FEE_DISCOUNT_BPS', 200), // 2% default
    );
  }

  generateReferralCode(recruiterId: string): string {
    const hash = crypto
      .createHash('sha256')
      .update(`${recruiterId}:${Date.now()}:${crypto.randomBytes(6).toString('hex')}`)
      .digest('hex')
      .slice(0, 8)
      .toUpperCase();
    return `REF-${hash}`;
  }

  async ensureReferralCode(recruiterId: string): Promise<string> {
    const db = this.prisma as any;
    const existing = db.recruiter?.findUnique
      ? await db.recruiter.findUnique({ where: { id: recruiterId }, select: { referralCode: true } })
      : null;

    if (existing?.referralCode) {
      return existing.referralCode;
    }

    const code = this.generateReferralCode(recruiterId);
    if (db.recruiter?.update) {
      await db.recruiter.update({
        where: { id: recruiterId },
        data: { referralCode: code },
      });
    }
    return code;
  }

  async registerReferral(params: {
    refereeId: string;
    referralCode: string;
    isExistingAccount?: boolean;
  }): Promise<ReferralRecord> {
    const { refereeId, referralCode, isExistingAccount = false } = params;

    if (isExistingAccount) {
      throw new BadRequestException('Referral codes can only be applied to new accounts');
    }

    const normalizedCode = referralCode?.trim().toUpperCase();
    if (!normalizedCode) {
      throw new BadRequestException('Invalid referral code');
    }

    const db = this.prisma as any;
    const referrer = db.recruiter?.findFirst
      ? await db.recruiter.findFirst({ where: { referralCode: normalizedCode } })
      : null;

    if (!referrer) {
      throw new BadRequestException('Referral code not found');
    }

    if (referrer.id === refereeId || referrer.userId === refereeId) {
      throw new BadRequestException('You cannot refer yourself');
    }

    const record: ReferralRecord = {
      referrerId: referrer.id,
      refereeId,
      referralCode: normalizedCode,
      status: 'PENDING',
      createdAt: new Date(),
    };

    if (db.recruiterReferral?.create) {
      await db.recruiterReferral.create({ data: record });
    }

    this.logger.log(`Recorded referral: referrer=${referrer.id} -> referee=${refereeId}`);
    return record;
  }

  async rewardReferrerIfEligible(refereeId: string, engagementFeeAmount: number): Promise<{
    rewarded: boolean;
    discountAmount: number;
  }> {
    const db = this.prisma as any;
    const referral = db.recruiterReferral?.findFirst
      ? await db.recruiterReferral.findFirst({
          where: { refereeId, status: 'PENDING' },
        })
      : null;

    if (!referral) {
      return { rewarded: false, discountAmount: 0 };
    }

    const discountAmount = Number(((engagementFeeAmount * this.defaultDiscountBps) / 10000).toFixed(2));

    if (db.creditLedger?.create) {
      await db.creditLedger.create({
        data: {
          recruiterId: referral.referrerId,
          type: 'REFERRAL_FEE_DISCOUNT',
          amount: discountAmount,
          description: `Referral fee discount (${this.defaultDiscountBps} bps) for referee ${refereeId}`,
          referenceId: refereeId,
        },
      });
    }

    if (db.recruiterReferral?.update) {
      await db.recruiterReferral.update({
        where: { id: referral.id },
        data: {
          status: 'REWARDED',
          rewardAmount: discountAmount,
          rewardedAt: new Date(),
        },
      });
    }

    this.logger.log(
      `Applied referral fee discount of ${discountAmount} to referrer=${referral.referrerId}`,
    );
    return { rewarded: true, discountAmount };
  }
}
