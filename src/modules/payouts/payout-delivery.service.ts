import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NotificationType } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StellarService } from '../../common/stellar/stellar.service';
import { StellarError, StellarErrorCode } from '../../common/stellar/stellar.error';
import { NotificationsService } from '../notifications/notifications.service';

export type ReleaseResult =
  | { mode: 'direct'; txHash: string }
  | { mode: 'claimable_balance'; txHash: string; balanceId: string }
  | { mode: 'path_payment'; txHash: string; deliveryTxHash: string; deliveredAsset: string; deliveredAmount: string };

const CB_CREATE_ATTEMPTS = 3;

/**
 * Releases milestone payments safely for non-native assets.
 *
 * A direct release to a recruiter without a trustline for the engagement's
 * asset fails on-chain. Before releasing we check the trustline; when it is
 * missing we release to the platform relay account instead and hand the funds
 * to the recruiter as a claimable balance they can claim once they add the
 * trustline. The relay can reclaim after CLAIMABLE_BALANCE_RECLAIM_DAYS so
 * funds are never stranded.
 */
@Injectable()
export class PayoutDeliveryService {
  private readonly logger = new Logger(PayoutDeliveryService.name);
  private readonly reclaimDays: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly stellar: StellarService,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService,
  ) {
    this.reclaimDays = Number(config.get('CLAIMABLE_BALANCE_RECLAIM_DAYS', 90));
  }


  private getAllowedTokens(): string[] {
    const raw = this.config.get<string>('ALLOWED_TOKENS', '');
    return raw.split(',').map((t) => t.trim()).filter(Boolean);
  }

  private async recordMilestonePayout(data: {
    engagementId: string;
    milestoneIndex: number;
    sourceAsset: string;
    sourceAmount: string;
    deliveredAsset: string;
    deliveredAmount: string;
    exchangeRate: string;
    pathUsed: boolean;
    txHash: string;
  }) {
    // Best-effort record; do not fail the release if recording fails.
    try {
      await (this.prisma as any).milestonePayout.upsert({
        where: { engagementId_milestoneIndex: { engagementId: data.engagementId, milestoneIndex: data.milestoneIndex } },
        update: data,
        create: data,
      });
    } catch (err) {
      this.logger.warn(`Failed to record milestone payout for ${data.engagementId}[${data.milestoneIndex}]: ${(err as Error).message}`);
    }
  }
  async releaseMilestone(engagementId: string, milestoneIndex: number): Promise<ReleaseResult> {
    // Idempotency: a previous attempt already delivered via claimable balance.
    const existing = await this.prisma.claimableBalance.findUnique({
      where: { engagementId_milestoneIndex: { engagementId, milestoneIndex } },
    });
    if (existing) {
      return { mode: 'claimable_balance', txHash: existing.txHash, balanceId: existing.balanceId };
    }

    const milestone = await this.prisma.milestone.findUnique({
      where: { engagementId_milestoneIndex: { engagementId, milestoneIndex } },
      select: {
        amount: true,
        engagement: { select: { recruiterAddress: true, recruiterId: true, tokenAddress: true } },
      },
    });

    if (!milestone) {
      // Unknown locally — keep legacy behaviour and let the contract decide.
      return { mode: 'direct', txHash: await this.stellar.releaseMilestonePayment(engagementId, milestoneIndex) };
    }

    const { recruiterAddress, tokenAddress } = milestone.engagement;
    const recruiterId = milestone.engagement.recruiterId;
    const amount = BigInt(milestone.amount ?? 0);

    // Preferred payout asset (issue #612): attempt path payment when recruiter opted in.
    const preferred = await this.tryPreferredAssetPayout({
      engagementId,
      milestoneIndex,
      recruiterId,
      recruiterAddress,
      sourceAsset: tokenAddress,
      sourceAmount: amount,
    });
    if (preferred) return preferred;

    const hasTrustline = await this.stellar.hasTrustline(recruiterAddress, tokenAddress);
    if (hasTrustline) {
      const txHash = await this.stellar.releaseMilestonePayment(engagementId, milestoneIndex);
      await this.recordMilestonePayout({
        engagementId,
        milestoneIndex,
        sourceAsset: tokenAddress,
        sourceAmount: amount.toString(),
        deliveredAsset: tokenAddress,
        deliveredAmount: amount.toString(),
        exchangeRate: '1',
        pathUsed: false,
        txHash,
      });
      return { mode: 'direct', txHash };
    }

    return this.releaseAsClaimableBalance({
      engagementId,
      milestoneIndex,
      recruiterAddress,
      recruiterId,
      tokenAddress,
      amount,
    });
  }

  private async tryPreferredAssetPayout(params: {
    engagementId: string;
    milestoneIndex: number;
    recruiterId: string | null;
    recruiterAddress: string;
    sourceAsset: string;
    sourceAmount: bigint;
  }): Promise<ReleaseResult | null> {
    const { engagementId, milestoneIndex, recruiterId, recruiterAddress, sourceAsset, sourceAmount } = params;
    if (!recruiterId || sourceAmount <= 0n) return null;

    const recruiter = await this.prisma.user.findUnique({
      where: { id: recruiterId },
      select: { preferredPayoutAsset: true, maxPayoutSlippageBps: true } as any,
    }) as any;
    const preferredAsset = recruiter?.preferredPayoutAsset;
    if (!preferredAsset || preferredAsset === sourceAsset) return null;

    const allowed = this.getAllowedTokens();
    if (allowed.length > 0 && !allowed.includes(preferredAsset)) {
      this.logger.warn(`Preferred payout asset ${preferredAsset} for recruiter ${recruiterId} is not in ALLOWED_TOKENS; falling back`);
      return null;
    }

    // Destination must be able to receive the preferred asset.
    const hasPreferredTrustline = await this.stellar.hasTrustline(recruiterAddress, preferredAsset);
    if (!hasPreferredTrustline) return null;

    const quote = await this.stellar.findStrictSendPath({
      sourceAsset,
      sourceAmountStroops: sourceAmount,
      destAsset: preferredAsset,
    });
    if (!quote || quote.destinationAmountStroops <= 0n) {
      this.logger.log(`No path found for ${engagementId}[${milestoneIndex}] ${sourceAsset} -> ${preferredAsset}; falling back`);
      return null;
    }

    const slippageBps = Math.max(0, Math.min(10_000, recruiter?.maxPayoutSlippageBps ?? 100));
    const destMin = (quote.destinationAmountStroops * BigInt(10_000 - slippageBps)) / 10_000n;
    if (destMin <= 0n) {
      this.logger.warn(`Slippage/destination too low for ${engagementId}[${milestoneIndex}]; falling back`);
      return null;
    }

    const relay = this.stellar.getBackendAccountAddress();
    if (!relay) return null;

    // Release original asset to relay, then path-pay to recruiter in preferred asset.
    const releaseTxHash = await this.stellar.releaseMilestonePaymentTo(engagementId, milestoneIndex, relay);
    try {
      const deliveryTxHash = await this.stellar.sendStrictSendPathPayment({
        destination: recruiterAddress,
        sourceAsset,
        sourceAmountStroops: sourceAmount,
        destAsset: preferredAsset,
        destMinStroops: destMin,
        path: quote.path,
      });

      const rate = quote.destinationAmountStroops > 0n
        ? (Number(quote.destinationAmountStroops) / Number(sourceAmount)).toString()
        : '0';

      await this.recordMilestonePayout({
        engagementId,
        milestoneIndex,
        sourceAsset,
        sourceAmount: sourceAmount.toString(),
        deliveredAsset: preferredAsset,
        deliveredAmount: quote.destinationAmountStroops.toString(),
        exchangeRate: rate,
        pathUsed: true,
        txHash: deliveryTxHash,
      });

      return {
        mode: 'path_payment',
        txHash: releaseTxHash,
        deliveryTxHash,
        deliveredAsset: preferredAsset,
        deliveredAmount: quote.destinationAmountStroops.toString(),
      };
    } catch (err) {
      this.logger.warn(
        `Path payment failed for ${engagementId}[${milestoneIndex}], falling back to original asset: ${(err as Error).message}`,
      );
      // Funds were already released to relay. Do NOT release again; hand over original asset.
      try {
        const hasTrustline = await this.stellar.hasTrustline(recruiterAddress, sourceAsset);
        if (hasTrustline) {
          // Send original asset from relay to recruiter directly.
          const deliveryTxHash = await this.stellar.sendStrictSendPathPayment({
            destination: recruiterAddress,
            sourceAsset,
            sourceAmountStroops: sourceAmount,
            destAsset: sourceAsset,
            destMinStroops: sourceAmount,
            path: [],
          });
          await this.recordMilestonePayout({
            engagementId,
            milestoneIndex,
            sourceAsset,
            sourceAmount: sourceAmount.toString(),
            deliveredAsset: sourceAsset,
            deliveredAmount: sourceAmount.toString(),
            exchangeRate: '1',
            pathUsed: false,
            txHash: deliveryTxHash,
          });
          return { mode: 'direct', txHash: deliveryTxHash };
        }
        // No trustline for original asset either: create claimable balance from relay (no contract release).
        const created = await this.stellar.createClaimableBalance({
          recipient: recruiterAddress,
          tokenAddress: sourceAsset,
          amountStroops: sourceAmount,
          reclaimAfterSeconds: this.reclaimDays * 24 * 60 * 60,
          memo: `hs:${engagementId}`,
        });
        await this.prisma.claimableBalance.create({
          data: {
            balanceId: created.balanceId,
            recruiterId,
            recipientAddress: recruiterAddress,
            engagementId,
            milestoneIndex,
            asset: sourceAsset,
            amount: sourceAmount,
            txHash: created.txHash,
          },
        });
        await this.notifyCreated({ engagementId, milestoneIndex, recruiterAddress, tokenAddress: sourceAsset, amount: sourceAmount, balanceId: created.balanceId });
        return { mode: 'claimable_balance', txHash: created.txHash, balanceId: created.balanceId };
      } catch (fallbackErr) {
        this.logger.error(
          `MANUAL ACTION REQUIRED: original asset funds for ${engagementId}[${milestoneIndex}] are in relay ${relay} after failed path payment`,
        );
        throw fallbackErr;
      }
    }
  }

  private async releaseAsClaimableBalance(params: {
    engagementId: string;
    milestoneIndex: number;
    recruiterAddress: string;
    recruiterId: string | null;
    tokenAddress: string;
    amount: bigint;
  }): Promise<ReleaseResult> {
    const { engagementId, milestoneIndex, recruiterAddress, tokenAddress, amount } = params;
    if (amount <= 0n) {
      throw new StellarError(
        `Milestone ${engagementId}[${milestoneIndex}] has no amount; cannot create a claimable balance`,
        StellarErrorCode.TRANSACTION_FAILED,
      );
    }

    const relay = this.stellar.getBackendAccountAddress();
    if (!relay) {
      throw new StellarError(
        'Recruiter has no trustline and the relay keypair is not configured',
        StellarErrorCode.KEYPAIR_NOT_CONFIGURED,
      );
    }

    this.logger.warn(
      `Recruiter ${recruiterAddress} has no trustline for ${tokenAddress}; routing ${engagementId}[${milestoneIndex}] via claimable balance`,
    );

    const releaseTxHash = await this.stellar.releaseMilestonePaymentTo(engagementId, milestoneIndex, relay);

    // The escrow release is final from here on. Retry the hand-over before giving up so
    // callers do not re-attempt the (now non-repeatable) contract release.
    let created: { balanceId: string; txHash: string } | undefined;
    let lastError: unknown;
    for (let attempt = 1; attempt <= CB_CREATE_ATTEMPTS && !created; attempt++) {
      try {
        created = await this.stellar.createClaimableBalance({
          recipient: recruiterAddress,
          tokenAddress,
          amountStroops: amount,
          reclaimAfterSeconds: this.reclaimDays * 24 * 60 * 60,
          memo: `hs:${engagementId}`,
        });
      } catch (err) {
        lastError = err;
        this.logger.error(
          `Claimable balance attempt ${attempt}/${CB_CREATE_ATTEMPTS} failed for ${engagementId}[${milestoneIndex}]: ${(err as Error).message}`,
        );
      }
    }
    if (!created) {
      this.logger.error(
        `MANUAL ACTION REQUIRED: ${amount} stroops of ${tokenAddress} for ${engagementId}[${milestoneIndex}] ` +
          `were released to relay ${relay} (tx ${releaseTxHash}) but the claimable balance could not be created`,
      );
      throw lastError;
    }

    await this.prisma.claimableBalance.create({
      data: {
        balanceId: created.balanceId,
        recruiterId: params.recruiterId,
        recipientAddress: recruiterAddress,
        engagementId,
        milestoneIndex,
        asset: tokenAddress,
        amount,
        txHash: created.txHash,
      },
    });

    await this.notifyCreated({ ...params, balanceId: created.balanceId });
    return { mode: 'claimable_balance', txHash: releaseTxHash, balanceId: created.balanceId };
  }

  private async notifyCreated(p: {
    engagementId: string;
    milestoneIndex: number;
    recruiterAddress: string;
    tokenAddress: string;
    amount: bigint;
    balanceId: string;
  }) {
    const [code, issuer] = p.tokenAddress.split(':');
    const human = this.stellar.stroopsToUsdc(p.amount);
    await this.notifications.notifyUser(
      p.recruiterAddress,
      NotificationType.CLAIMABLE_BALANCE_CREATED,
      `Claim your ${human} ${code} payment`,
      claimInstructions({ human, code, issuer, balanceId: p.balanceId, reclaimDays: this.reclaimDays }) +
        ` (Milestone ${p.milestoneIndex} on engagement ${p.engagementId}.)`,
      {
        engagementId: p.engagementId,
        milestoneIndex: p.milestoneIndex,
        balanceId: p.balanceId,
        assetCode: code,
        assetIssuer: issuer,
        amount: human,
      },
    );
  }
}

export function claimInstructions(p: {
  human: string;
  code: string;
  issuer: string;
  balanceId: string;
  reclaimDays: number;
}): string {
  return (
    `Your wallet has no trustline for ${p.code}, so ${p.human} ${p.code} is waiting for you as a claimable balance. ` +
    `To receive it: 1) add a trustline for ${p.code} issued by ${p.issuer} in your Stellar wallet; ` +
    `2) claim balance ${p.balanceId} (most wallets show pending claimable balances automatically). ` +
    `Unclaimed funds return to HireSettle after ${p.reclaimDays} days.`
  );
}
