import { Injectable, NotFoundException, Logger, UnprocessableEntityException, ForbiddenException, BadRequestException, ConflictException, Optional } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StellarService } from '../../common/stellar/stellar.service';
import { PayoutDeliveryService } from '../payouts/payout-delivery.service';
import { S3Service } from '../../common/s3/s3.service';
import { DisputeOutcome, FileScanStatus, MilestoneKind, MilestoneStatus, NotificationType } from '@prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import { DisputeActor, DisputesService } from '../disputes/disputes.service';
import { BulkMilestoneItemDto } from './dto/bulk-create-milestones.dto';
import { ProofVersionsService } from './proof-versions.service';
import { FileScanService } from '../../common/file-scan/file-scan.service';
import { buildProofChecklist, normalizeProofRequirements } from './proof-requirements';

@Injectable()
export class MilestonesService {
  private readonly logger = new Logger(MilestonesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stellar: StellarService,
    private readonly notifications: NotificationsService,
    private readonly s3: S3Service,
    private readonly disputes: DisputesService,
    @Optional() private readonly fileScan?: FileScanService,
    @Optional() private readonly payoutDelivery?: PayoutDeliveryService,
  ) {}

  /** Trustline-aware release (falls back to a claimable balance); plain contract release when not wired. */
  private async releasePayment(engagementId: string, milestoneIndex: number): Promise<void> {
    if (this.payoutDelivery) {
      await this.payoutDelivery.releaseMilestone(engagementId, milestoneIndex);
    } else {
      await this.stellar.releaseMilestonePayment(engagementId, milestoneIndex);
    }
  }

  async findByEngagement(engagementId: string) {
    return this.prisma.milestone.findMany({
      where: { engagementId },
      orderBy: { milestoneIndex: 'asc' },
    });
  }

  async findByEngagementForUser(engagementId: string, user: any) {
    const engagement = await this.prisma.engagement.findUnique({ where: { id: engagementId } });
    if (!engagement) throw new NotFoundException(`Engagement ${engagementId} not found`);
    this.checkPartyAccess(engagement, user);
    return this.prisma.milestone.findMany({
      where: { engagementId },
      orderBy: { milestoneIndex: 'asc' },
    });
  }

  async findOne(engagementId: string, milestoneIndex: number) {
    const m = await this.prisma.milestone.findUnique({
      where: { engagementId_milestoneIndex: { engagementId, milestoneIndex } },
    });
    if (!m) throw new NotFoundException(
      `Milestone ${milestoneIndex} not found on engagement ${engagementId}`,
    );
    return m;
  }

  async findOneForUser(engagementId: string, milestoneIndex: number, user: any) {
    const m = await this.prisma.milestone.findUnique({
      where: { engagementId_milestoneIndex: { engagementId, milestoneIndex } },
      include: { engagement: true },
    });
    if (!m) throw new NotFoundException(
      `Milestone ${milestoneIndex} not found on engagement ${engagementId}`,
    );
    this.checkPartyAccess((m as any).engagement, user);
    const { engagement: _, ...milestone } = m as any;
    const approvals = await this.getApprovalCount(milestone.id);
    const proofVersions = await this.proofVersions.history(milestone.id);
    const proofChecklist = buildProofChecklist(
      milestone.proofRequirements ?? [],
      (proofVersions[0] as any)?.requirementEvidence,
    );
    return { ...milestone, approvals, proofVersions, proofChecklist };
  }

  async findById(id: string, user: any) {
    const m = await this.prisma.milestone.findUnique({
      where: { id },
      include: { engagement: true },
    });
    if (!m) throw new NotFoundException(`Milestone ${id} not found`);
    this.checkPartyAccess((m as any).engagement, user);
    const { engagement: _, ...milestone } = m as any;
    const approvals = await this.getApprovalCount(milestone.id);
    const proofVersions = await this.proofVersions.history(milestone.id);
    const proofChecklist = buildProofChecklist(
      milestone.proofRequirements ?? [],
      (proofVersions[0] as any)?.requirementEvidence,
    );
    return { ...milestone, approvals, proofVersions, proofChecklist };
  }

  private checkPartyAccess(engagement: any, user: any): void {
    if (user?.role === 'ADMIN') return;
    const addr = user?.stellarAddress;
    if (!addr) throw new ForbiddenException('Not a party to this engagement');
    const parties = [engagement.companyAddress, engagement.recruiterAddress, engagement.arbiterAddress];
    if (!parties.includes(addr)) throw new ForbiddenException('Not a party to this engagement');
  }

  /**
   * Get remaining days until a Locked milestone unlocks.
   * Queries the chain via is_milestone_unlockable() and ledgers_until_unlock().
   */
  async getRetentionTimer(engagementId: string, milestoneIndex: number) {
    const milestone = await this.findOne(engagementId, milestoneIndex);
    const unlockable = await this.stellar.isMilestoneUnlockable(engagementId, milestoneIndex);

    if (unlockable) {
      return { daysRemaining: 0, ledgersRemaining: 0, unlockable: true };
    }

    const ledgersRemaining = await this.stellar.ledgersUntilUnlock(engagementId, milestoneIndex);
    const daysRemaining = this.stellar.ledgersToDays(ledgersRemaining);

    return {
      daysRemaining,
      ledgersRemaining,
      unlockable: false,
      estimatedUnlockAt: milestone.unlockEstimatedAt,
    };
  }

  // ----------------------------------------------------------
  // BULK CREATE (Issue #172)
  // ----------------------------------------------------------

  /**
   * Appends a batch of milestones to an engagement in a single transactional
   * pass. The batch's paymentPercent values must sum to exactly 100
   * (enforced by @MilestonesSum100() on BulkCreateMilestonesDto — the same
   * validator used for single-call engagement creation).
   */
  async bulkCreate(engagementId: string, items: BulkMilestoneItemDto[], user: any) {
    const engagement = await this.prisma.engagement.findUnique({ where: { id: engagementId } });
    if (!engagement) throw new NotFoundException(`Engagement ${engagementId} not found`);

    if (user?.role !== 'ADMIN' && engagement.companyAddress !== user?.stellarAddress) {
      throw new ForbiddenException('Only the company party may add milestones to this engagement');
    }

    const lastMilestone = await this.prisma.milestone.findFirst({
      where: { engagementId },
      orderBy: { milestoneIndex: 'desc' },
    });
    const startIndex = lastMilestone ? lastMilestone.milestoneIndex + 1 : 0;

    const currentLedger = await this.stellar.getLatestLedger();

    const milestoneData = items.map((item, offset) => {
      const isRetention = item.kind === 'RETENTION';
      const validAfterLedger = isRetention && item.retentionDays
        ? currentLedger + item.retentionDays * 17_280
        : null;
      const unlockEstimatedAt = validAfterLedger
        ? this.stellar.ledgerToDateTime(validAfterLedger, currentLedger)
        : null;

      return {
        engagementId,
        milestoneIndex: startIndex + offset,
        name: item.name,
        kind: item.kind as MilestoneKind,
        paymentPercent: item.paymentPercent,
        retentionDays: isRetention ? (item.retentionDays ?? null) : null,
        validAfterLedger,
        unlockEstimatedAt,
        status: isRetention ? MilestoneStatus.LOCKED : MilestoneStatus.PENDING,
      };
    });

    return this.prisma.$transaction(async (tx) => {
      const created: Awaited<ReturnType<typeof tx.milestone.create>>[] = [];
      for (const data of milestoneData) {
        created.push(await tx.milestone.create({ data }));
      }

      for (const m of created) {
        if (m.kind === MilestoneKind.RETENTION && m.unlockEstimatedAt && m.validAfterLedger) {
          await tx.retentionSchedule.create({
            data: {
              engagementId,
              milestoneIndex: m.milestoneIndex,
              validAfterLedger: m.validAfterLedger,
              unlockAt: m.unlockEstimatedAt,
              notifyAt: new Date(m.unlockEstimatedAt.getTime() - 3 * 24 * 60 * 60 * 1000),
            },
          });
        }
      }

      return created;
    });
  }

  // ----------------------------------------------------------
  // Core Business/Validation Methods
  // ----------------------------------------------------------

  async getCurrentLedgerSequence(): Promise<number> {
    return this.stellar.getCurrentLedgerSequence();
  }

  async findActiveRetentionMilestones() {
    return this.prisma.milestone.findMany({
      where: {
        kind: 'RETENTION',
        status: MilestoneStatus.LOCKED,
      },
    });
  }

  async unlockRetentionOnChain(milestoneId: string): Promise<void> {
    const milestone = await this.prisma.milestone.findUnique({ where: { id: milestoneId } });
    if (!milestone) return;

    try {
      const txHash = await this.stellar.unlockRetentionMilestone(
        milestone.engagementId,
        milestone.milestoneIndex,
      );

      await this.prisma.milestone.update({
        where: { id: milestoneId },
        data: { status: MilestoneStatus.PENDING },
      });

      await this.prisma.retentionSchedule.updateMany({
        where: {
          engagementId: milestone.engagementId,
          milestoneIndex: milestone.milestoneIndex,
        },
        data: { unlocked: true },
      });
    } catch (error) {
      this.logger.error(`Failed executing on-chain unlock contract validation for milestone ${milestoneId}:`, error);
      throw error;
    }
  }

  async sendRetentionWarningNotification(milestoneId: string): Promise<void> {
    const milestone = await this.prisma.milestone.findUnique({ where: { id: milestoneId } });
    if (!milestone) return;

    this.logger.log(`[Notification Sent] RETENTION_WINDOW_APPROACHING for milestone ${milestoneId}`);

    await this.prisma.milestone.update({
      where: { id: milestoneId },
      data: { approachingNotificationSent: true } as any, // fallback handling if field is implicit
    });

    await this.prisma.retentionSchedule.updateMany({
      where: {
        engagementId: milestone.engagementId,
        milestoneIndex: milestone.milestoneIndex,
      },
      data: { notified: true },
    });
  }

  /**
   * When an engagement opts into sequential milestones (#473), milestone N
   * cannot be confirmed until milestone N-1 is CONFIRMED.
   */
  private async assertSequentialOrder(engagement: any, milestoneIndex: number): Promise<void> {
    if (!engagement?.sequentialMilestones) return;
    if (milestoneIndex <= 0) return;

    const previous = await this.prisma.milestone.findUnique({
      where: {
        engagementId_milestoneIndex: {
          engagementId: engagement.id,
          milestoneIndex: milestoneIndex - 1,
        },
      },
    });

    if (!previous || previous.status !== MilestoneStatus.CONFIRMED) {
      throw new ConflictException(
        `Milestone ${milestoneIndex} cannot be confirmed until milestone ${milestoneIndex - 1} is confirmed.`,
      );
    }
  }

  async confirmMilestone(engagementId: string, milestoneIndex: number) {
    const milestone = await this.findOne(engagementId, milestoneIndex);
    const engagement = await this.prisma.engagement.findUnique({ where: { id: engagementId } });
    if (!engagement) throw new NotFoundException('Engagement not found');
    await this.assertSequentialOrder(engagement, milestoneIndex);
    const paymentReleased = BigInt(milestone.amount || 0);
    return this.markConfirmed(engagementId, milestoneIndex, paymentReleased);
  }

  async approveMilestone(engagementId: string, milestoneIndex: number, user: any, proofVersion?: number) {
    const milestone = await this.findOne(engagementId, milestoneIndex);
    if (milestone.status !== MilestoneStatus.PROOF_SUBMITTED) {
      throw new UnprocessableEntityException('Milestone must have proof submitted before approval.');
    }
    // Only the latest proof version can be approved (#376)
    await this.proofVersions.assertReviewable(milestone.id, proofVersion);

    const engagement = await this.prisma.engagement.findUnique({ where: { id: engagementId } });
    if (!engagement) throw new NotFoundException('Engagement not found');

    await this.assertSequentialOrder(engagement, milestoneIndex);

    const requiredApprovals = engagement.requiredApprovals || 1;

    const existingApproval = await this.prisma.milestoneApproval.findUnique({
      where: { milestoneId_userId: { milestoneId: milestone.id, userId: user.id } },
    });
    if (existingApproval) {
      throw new BadRequestException('You have already approved this milestone.');
    }

    await this.prisma.milestoneApproval.create({
      data: { milestoneId: milestone.id, userId: user.id },
    });

    const approvalCount = await this.prisma.milestoneApproval.count({
      where: { milestoneId: milestone.id },
    });

    if (approvalCount >= requiredApprovals) {
      await this.releasePayment(engagementId, milestoneIndex);
      const paymentReleased = BigInt(milestone.amount || 0);
      const updated = await this.markConfirmed(engagementId, milestoneIndex, paymentReleased);
      await this.proofVersions.markApproved(milestone.id, user.id);

      const recruiterId = engagement.recruiterId || '';
      if (recruiterId) {
        await this.prisma.notification.create({
          data: {
            userId: recruiterId,
            type: 'PAYMENT_RELEASED',
            title: 'Payment Released',
            message: `Payment released for milestone ${milestoneIndex} on engagement ${engagementId}.`,
          } as any,
        });
      }

      return { ...updated, approvals: approvalCount, requiredApprovals, confirmed: true };
    }

    return { approvals: approvalCount, requiredApprovals, confirmed: false };
  }

  async getApprovalCount(milestoneId: string): Promise<number> {
    return this.prisma.milestoneApproval.count({ where: { milestoneId } });
  }

  // ----------------------------------------------------------
  // MILESTONE STATE MACHINE TRANSITIONS (Issue #44)
  // ----------------------------------------------------------

  async submitProofFlow(engagementId: string, milestoneIndex: number, proofHash: string) {
    const milestone = await this.findOne(engagementId, milestoneIndex);
    if (milestone.status !== MilestoneStatus.PENDING) {
      throw new UnprocessableEntityException('Milestone must be PENDING to submit proof.');
    }

    const updated = await this.markProofSubmitted(engagementId, milestoneIndex, proofHash);

    const engagement = await this.prisma.engagement.findUnique({ where: { id: engagementId } });
    if (engagement) {
      await this.prisma.notification.create({
        data: {
          userId: engagement.companyId || '', 
          type: 'PROOF_SUBMITTED',
          title: 'Proof Submitted',
          message: `Proof documentation has been submitted for milestone ${milestoneIndex}. Please confirm or dispute.`,
        } as any
      });
    }

    return updated;
  }

  async confirmFlow(engagementId: string, milestoneIndex: number, user?: any) {
    const milestone = await this.findOne(engagementId, milestoneIndex);
    if (milestone.status !== MilestoneStatus.PROOF_SUBMITTED) {
      throw new UnprocessableEntityException('Milestone proof must be submitted before confirmation.');
    }
    await this.proofVersions.assertReviewable(milestone.id);

    const engagement = await this.prisma.engagement.findUnique({ where: { id: engagementId } });
    if (!engagement) throw new NotFoundException('Engagement not found');

    await this.assertSequentialOrder(engagement, milestoneIndex);

    const requiredApprovals = engagement.requiredApprovals || 1;

    if (user && user.id) {
      const existingApproval = await this.prisma.milestoneApproval.findUnique({
        where: { milestoneId_userId: { milestoneId: milestone.id, userId: user.id } },
      });
      if (!existingApproval) {
        await this.prisma.milestoneApproval.create({
          data: { milestoneId: milestone.id, userId: user.id },
        });
      }
    }

    const approvalCount = await this.prisma.milestoneApproval.count({
      where: { milestoneId: milestone.id },
    });

    if (approvalCount < requiredApprovals) {
      return { approvals: approvalCount, requiredApprovals, confirmed: false };
    }

    await this.releasePayment(engagementId, milestoneIndex);

    const paymentReleased = BigInt(milestone.amount || 0);
    const updated = await this.markConfirmed(engagementId, milestoneIndex, paymentReleased);
    await this.proofVersions.markApproved(milestone.id, user?.id ?? null);

    if (engagement) {
      await this.prisma.notification.create({
        data: {
          userId: engagement.recruiterId || '',
          type: 'PAYMENT_RELEASED',
          title: 'Payment Released',
          message: `Payment released for milestone ${milestoneIndex} on engagement ${engagementId}.`,
        } as any,
      });
    }

    return updated;
  }

  async disputeFlow(engagementId: string, milestoneIndex: number, reason: string) {
    const milestone = await this.findOne(engagementId, milestoneIndex);
    if (milestone.status !== MilestoneStatus.PROOF_SUBMITTED) {
      throw new UnprocessableEntityException('Can only dispute milestones that have proof submitted.');
    }

    const updated = await this.prisma.milestone.update({
      where: { engagementId_milestoneIndex: { engagementId, milestoneIndex } },
      data: { 
        status: MilestoneStatus.DISPUTED,
        disputeReason: reason,
      } as any,
    });

    // Opens the Dispute record, starts its SLA clock and auto-assigns an arbiter (#381, #383)
    await this.disputes.openForMilestone(milestone.id, { reason });

    const engagement = await this.prisma.engagement.findUnique({ where: { id: engagementId } });
    if (engagement) {
      const targets = [engagement.companyId, engagement.recruiterId, engagement.arbiterId].filter(Boolean);
      for (const target of targets) {
        await this.prisma.notification.create({
          data: {
            userId: target,
            type: 'DISPUTE_RAISED',
            title: 'Dispute Raised',
            message: `A dispute has been raised on milestone ${milestoneIndex}.`,
          } as any
        });
      }
    }

    return updated;
  }

  async resolveDisputeFlow(engagementId: string, milestoneIndex: number, resolution: string, actor?: DisputeActor) {
    const milestone = await this.findOne(engagementId, milestoneIndex);
    if (milestone.status !== MilestoneStatus.DISPUTED) {
      throw new UnprocessableEntityException('Milestone is not under an active dispute phase.');
    }

    // Tracked disputes go through the appeal window before funds move (#382);
    // only legacy disputes without a Dispute record settle immediately.
    const dispute = await this.disputes.recordDecision(milestone.id, resolution as DisputeOutcome, actor);
    if (dispute) {
      return { ...(await this.findOne(engagementId, milestoneIndex)), dispute };
    }

    const approved = resolution === 'RELEASE';

    if (!approved) {
      await this.prisma.refund.upsert({
        where: { milestoneId: milestone.id },
        update: { amount: BigInt(milestone.amount ?? 0), status: 'PENDING', reason: 'Resolved dispute in favor of the company' },
        create: { milestoneId: milestone.id, amount: BigInt(milestone.amount ?? 0), status: 'PENDING', reason: 'Resolved dispute in favor of the company' },
      });
    }

    await this.stellar.resolveMilestoneDispute(engagementId, milestoneIndex, approved);

    const updated = await this.markResolved(
      engagementId, 
      milestoneIndex, 
      approved, 
      approved ? BigInt(milestone.amount || 0) : undefined
    );

    const engagement = await this.prisma.engagement.findUnique({ where: { id: engagementId } });
    if (engagement) {
      const targets = [engagement.companyId, engagement.recruiterId];
      for (const target of targets) {
        await this.prisma.notification.create({
          data: {
            userId: target,
            type: 'DISPUTE_RESOLVED',
            title: 'Dispute Resolved',
            message: `The milestone ${milestoneIndex} dispute has been resolved: ${resolution}.`,
          } as any
        });
      }
    }

    return updated;
  }

  async bulkResolveDisputes(disputeIds: string[], resolution: string) {
    const results: Array<{ disputeId: string; success: boolean; data?: any; error?: string }> = [];

    for (const disputeId of disputeIds) {
      try {
        const milestone = await this.prisma.milestone.findUnique({
          where: { id: disputeId },
        });

        if (!milestone) {
          throw new NotFoundException(`Dispute ${disputeId} not found`);
        }

        const data = await this.resolveDisputeFlow(
          milestone.engagementId,
          milestone.milestoneIndex,
          resolution,
        );
        results.push({ disputeId, success: true, data });
      } catch (error) {
        results.push({
          disputeId,
          success: false,
          error: error instanceof Error ? error.message : 'Unable to resolve dispute',
        });
      }
    }

    return { results };
  }

  // Issue #262 — Bulk milestone status update
  private static readonly VALID_STATUS_TRANSITIONS: Record<MilestoneStatus, MilestoneStatus[]> = {
    [MilestoneStatus.LOCKED]: [MilestoneStatus.PENDING],
    [MilestoneStatus.PENDING]: [MilestoneStatus.PROOF_SUBMITTED],
    [MilestoneStatus.PROOF_SUBMITTED]: [MilestoneStatus.CONFIRMED, MilestoneStatus.DISPUTED],
    [MilestoneStatus.DISPUTED]: [MilestoneStatus.RESOLVED],
    [MilestoneStatus.CONFIRMED]: [],
    [MilestoneStatus.RESOLVED]: [],
  };

  async bulkUpdateMilestoneStatus(
    milestoneIds: string[],
    status: MilestoneStatus,
    reason: string,
    adminId: string,
  ) {
    const results: Array<{ milestoneId: string; success: boolean; data?: any; error?: string }> = [];

    for (const milestoneId of milestoneIds) {
      try {
        const milestone = await this.prisma.milestone.findUnique({
          where: { id: milestoneId },
        });

        if (!milestone) {
          throw new NotFoundException(`Milestone ${milestoneId} not found`);
        }

        const allowedTargets = MilestonesService.VALID_STATUS_TRANSITIONS[milestone.status] ?? [];
        if (!allowedTargets.includes(status)) {
          throw new UnprocessableEntityException(
            `Invalid transition from ${milestone.status} to ${status}`,
          );
        }

        const data = await this.updateMilestoneStatusByAdmin(
          milestone.engagementId,
          milestone.milestoneIndex,
          status,
          reason,
          adminId,
        );
        results.push({ milestoneId, success: true, data });
      } catch (error) {
        results.push({
          milestoneId,
          success: false,
          error: error instanceof Error ? error.message : 'Unable to update milestone status',
        });
      }
    }

    return { results };
  }

  // ----------------------------------------------------------
  // State update methods — called by EventsService
  // ----------------------------------------------------------

  async markUnlocked(engagementId: string, milestoneIndex: number) {
    return this.prisma.milestone.update({
      where: { engagementId_milestoneIndex: { engagementId, milestoneIndex } },
      data: { status: MilestoneStatus.PENDING },
    });
  }

  async markProofSubmitted(engagementId: string, milestoneIndex: number, proofHash: string) {
    const updated = await this.prisma.milestone.update({
      where: { engagementId_milestoneIndex: { engagementId, milestoneIndex } },
      data: { proofHash, status: MilestoneStatus.PROOF_SUBMITTED },
    });
    // On-chain submissions get a version too, so history is complete (#376)
    await this.proofVersions.recordVersion(updated.id, { proofHash });
    return updated;
  }

  async markConfirmed(engagementId: string, milestoneIndex: number, paymentReleased: bigint) {
    return this.prisma.milestone.update({
      where: { engagementId_milestoneIndex: { engagementId, milestoneIndex } },
      data: {
        status: MilestoneStatus.CONFIRMED,
        paymentReleased,
        confirmedAt: new Date(),
      },
    });
  }

  async markDisputed(engagementId: string, milestoneIndex: number) {
    const updated = await this.prisma.milestone.update({
      where: { engagementId_milestoneIndex: { engagementId, milestoneIndex } },
      data: { status: MilestoneStatus.DISPUTED },
    });
    await this.disputes.openForMilestone(updated.id);
    return updated;
  }

  async markResolved(
    engagementId: string,
    milestoneIndex: number,
    approved: boolean,
    paymentReleased?: bigint,
  ) {
    const updated = await this.prisma.milestone.update({
      where: { engagementId_milestoneIndex: { engagementId, milestoneIndex } },
      data: {
        status: approved ? MilestoneStatus.RESOLVED : MilestoneStatus.PENDING,
        ...(approved && paymentReleased ? { paymentReleased, confirmedAt: new Date() } : {}),
      },
    });
    await this.disputes.markSettledOnChain(updated.id);
    return updated;
  }

  async resolveDispute(engagementId: string, milestoneIndex: number, approved: boolean) {
    return this.markResolved(engagementId, milestoneIndex, approved);
  }

  /**
   * Reset milestones after a replacement is requested.
   * Mirrors what the contract does on-chain: Placement → Pending,
   * unconfirmed Retention milestones → Locked with updated unlock estimates.
   */
  async resetForReplacement(engagementId: string, currentLedger: number) {
    const milestones = await this.findByEngagement(engagementId);

    for (const m of milestones) {
      if (m.kind === 'PLACEMENT') {
        await this.prisma.milestone.update({
          where: { id: m.id },
          data: {
            status: MilestoneStatus.PENDING,
            proofHash: null,
            confirmedAt: null,
            paymentReleased: null,
          },
        });

        await this.prisma.milestoneApproval.deleteMany({
          where: { milestoneId: m.id },
        });
      } else if (
        m.kind === 'RETENTION' &&
        m.status !== MilestoneStatus.CONFIRMED &&
        m.status !== MilestoneStatus.RESOLVED
      ) {
        const newValidAfterLedger = m.retentionDays
          ? currentLedger + m.retentionDays * 17_280
          : m.validAfterLedger;

        const newUnlockAt = newValidAfterLedger
          ? this.stellar.ledgerToDateTime(newValidAfterLedger, currentLedger)
          : m.unlockEstimatedAt;

        await this.prisma.milestone.update({
          where: { id: m.id },
          data: {
            status: MilestoneStatus.LOCKED,
            proofHash: null,
            validAfterLedger: newValidAfterLedger,
            unlockEstimatedAt: newUnlockAt,
          },
        });

        await this.prisma.milestoneApproval.deleteMany({
          where: { milestoneId: m.id },
        });

        await this.prisma.retentionSchedule.upsert({
          where: { engagementId_milestoneIndex: { engagementId, milestoneIndex: m.milestoneIndex } },
          create: {
            engagementId,
            milestoneIndex: m.milestoneIndex,
            validAfterLedger: newValidAfterLedger!,
            unlockAt: newUnlockAt!,
            notifyAt: new Date(newUnlockAt!.getTime() - 3 * 24 * 60 * 60 * 1000),
          },
          update: {
            validAfterLedger: newValidAfterLedger!,
            unlockAt: newUnlockAt!,
            notifyAt: new Date(newUnlockAt!.getTime() - 3 * 24 * 60 * 60 * 1000),
            unlocked: false,
            notified: false,
          },
        });
      }
    }
  }

  // ----------------------------------------------------------
  // ADMIN OVERRIDES
  // ----------------------------------------------------------

  async adjustMilestonePercents(
    engagementId: string,
    adjustments: { milestoneIndex: number; paymentPercent: number }[],
    reason: string,
    userId: string,
  ) {
    const milestones = await this.prisma.milestone.findMany({ where: { engagementId } });
    if (!milestones.length) throw new NotFoundException(`No milestones found for engagement ${engagementId}`);

    // Validate none are confirmed
    for (const adj of adjustments) {
      const m = milestones.find((m) => m.milestoneIndex === adj.milestoneIndex);
      if (!m) throw new NotFoundException(`Milestone index ${adj.milestoneIndex} not found`);
      if (m.status === MilestoneStatus.CONFIRMED || m.status === MilestoneStatus.RESOLVED) {
        throw new BadRequestException(`Milestone ${adj.milestoneIndex} is already confirmed and cannot be adjusted`);
      }
    }

    // Build the full new percent map (unchanged milestones keep their current value)
    const percentMap = new Map(milestones.map((m) => [m.milestoneIndex, m.paymentPercent]));
    for (const adj of adjustments) percentMap.set(adj.milestoneIndex, adj.paymentPercent);
    const total = Array.from(percentMap.values()).reduce((s, v) => s + v, 0);
    if (total !== 100) throw new BadRequestException(`Adjusted percentages sum to ${total}, must equal 100`);

    return this.prisma.$transaction(async (tx) => {
      for (const adj of adjustments) {
        const m = milestones.find((m) => m.milestoneIndex === adj.milestoneIndex)!;
        await tx.milestone.update({
          where: { id: m.id },
          data: { paymentPercent: adj.paymentPercent },
        });
        await tx.auditLog.create({
          data: {
            entityType: 'Milestone',
            entityId: m.id,
            action: 'PERCENT_ADJUSTMENT',
            oldValue: String(m.paymentPercent),
            newValue: String(adj.paymentPercent),
            reason,
            changedBy: userId,
          },
        });
      }
      return tx.milestone.findMany({ where: { engagementId }, orderBy: { milestoneIndex: 'asc' } });
    });
  }

  /**
   * Company replaces a milestone's proof checklist. Only allowed before proof
   * is under review, so a recruiter's submission is never judged against a
   * list that changed after they submitted.
   */
  async setProofRequirements(engagementId: string, milestoneIndex: number, requirements: string[], user: any) {
    const m = await this.prisma.milestone.findUnique({
      where: { engagementId_milestoneIndex: { engagementId, milestoneIndex } },
      include: { engagement: true },
    });
    if (!m) throw new NotFoundException(`Milestone ${milestoneIndex} not found on engagement ${engagementId}`);
    if (user?.role !== 'ADMIN' && (m as any).engagement.companyAddress !== user?.stellarAddress) {
      throw new ForbiddenException('Only the company can change proof requirements');
    }
    if (m.status !== MilestoneStatus.PENDING && m.status !== MilestoneStatus.LOCKED) {
      throw new UnprocessableEntityException('Proof requirements can only be changed while the milestone is LOCKED or PENDING.');
    }
    return this.prisma.milestone.update({
      where: { id: m.id },
      data: { proofRequirements: normalizeProofRequirements(requirements) },
    });
  }

  async setPlacementDueDate(
    engagementId: string,
    milestoneIndex: number,
    placementDueAt: string | null,
    user: any,
  ) {
    const milestone = await this.prisma.milestone.findUnique({
      where: { engagementId_milestoneIndex: { engagementId, milestoneIndex } },
      include: { engagement: true },
    });
    if (!milestone) {
      throw new NotFoundException(
        `Milestone ${milestoneIndex} not found on engagement ${engagementId}`,
      );
    }
    this.checkPartyAccess((milestone as any).engagement, user);

    const updated = await this.prisma.milestone.update({
      where: { id: milestone.id },
      data: {
        placementDueAt: placementDueAt ? new Date(placementDueAt) : null,
        // Reset the reminder flag when the due date is changed
        reminderSent: false,
      },
    });

    this.logger.log(
      `placementDueAt set to ${placementDueAt ?? 'null'} for milestone ${milestone.id}`,
    );
    return updated;
  }

  async uploadEvidence(
    engagementId: string,
    milestoneIndex: number,
    file: Express.Multer.File,
    user: any,
  ) {
    const milestone = await this.prisma.milestone.findUnique({
      where: { engagementId_milestoneIndex: { engagementId, milestoneIndex } },
      include: { engagement: true },
    });
    if (!milestone) {
      throw new NotFoundException(`Milestone ${milestoneIndex} not found on engagement ${engagementId}`);
    }
    this.checkPartyAccess((milestone as any).engagement, user);

    // Reject evidence uploaded after the dispute's evidence window closed (#499).
    const dispute = await this.disputes.findActiveForMilestone(milestone.id);
    if (dispute && !this.disputes.isEvidenceWindowOpen(dispute)) {
      throw new BadRequestException(
        `The evidence submission window for this dispute closed at ${dispute.evidenceDeadline?.toISOString()}`,
      );
    }

    const key = `evidence/${engagementId}/${milestoneIndex}/${user.id}/${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    await this.s3.uploadFile(key, file.buffer, file.mimetype);

    // No download URL until the malware scan marks the file CLEAN (#471).
    const evidence = await this.prisma.disputeEvidence.create({
      data: {
        milestoneId: milestone.id,
        uploadedBy: user.id,
        fileName: file.originalname,
        fileSize: file.size,
        mimeType: file.mimetype,
        s3Path: key,
        scanStatus: FileScanStatus.PENDING,
      },
    });
    await this.fileScan?.enqueue('evidence', evidence.id);

    return { id: evidence.id, fileName: evidence.fileName, scanStatus: evidence.scanStatus, s3Url: null };
  }

  /**
   * Presigned download URL for an evidence file. Only files the malware scan
   * marked CLEAN can be downloaded (#471).
   */
  async getEvidenceDownloadUrl(
    engagementId: string,
    milestoneIndex: number,
    evidenceId: string,
    user: any,
  ) {
    const evidence = await this.prisma.disputeEvidence.findUnique({
      where: { id: evidenceId },
      include: { milestone: { include: { engagement: true } } },
    });
    if (
      !evidence ||
      evidence.milestone.engagementId !== engagementId ||
      evidence.milestone.milestoneIndex !== milestoneIndex
    ) {
      throw new NotFoundException(`Evidence ${evidenceId} not found on milestone ${milestoneIndex}`);
    }
    this.checkPartyAccess(evidence.milestone.engagement, user);

    if (evidence.scanStatus !== FileScanStatus.CLEAN) {
      throw new ConflictException(
        evidence.scanStatus === FileScanStatus.INFECTED
          ? 'This file failed malware scanning and has been quarantined'
          : 'This file is still being scanned for malware; try again shortly',
      );
    }

    return {
      id: evidence.id,
      fileName: evidence.fileName,
      mimeType: evidence.mimeType,
      url: await this.s3.getPresignedUrl(evidence.s3Path),
    };
  }

  async updateMilestoneStatusByAdmin(
    engagementId: string,
    milestoneIndex: number,
    newStatus: MilestoneStatus,
    reason: string,
    adminId: string,
  ) {
    const milestone = await this.prisma.milestone.findUnique({
      where: { engagementId_milestoneIndex: { engagementId, milestoneIndex } },
      include: { engagement: true },
    });

    if (!milestone) {
      throw new NotFoundException(
        `Milestone ${milestoneIndex} not found on engagement ${engagementId}`,
      );
    }

    const oldStatus = milestone.status;

    await this.prisma.$transaction(async (tx) => {
      await tx.milestone.update({
        where: { id: milestone.id },
        data: { status: newStatus },
      });

      await tx.auditLog.create({
        data: {
          entityType: 'Milestone',
          entityId: milestone.id,
          action: 'STATUS_OVERRIDE',
          oldValue: oldStatus,
          newValue: newStatus,
          reason,
          changedBy: adminId,
        },
      });

      // Notify all parties involved in the engagement
      const usersToNotify = [
        milestone.engagement.companyAddress,
        milestone.engagement.recruiterAddress,
        milestone.engagement.arbiterAddress,
      ];

      for (const address of usersToNotify) {
        await this.notifications.notifyUser(
          address,
          NotificationType.MILESTONE_CONFIRMED, // Using a generic notification type for now
          `Milestone ${milestoneIndex} status updated by Admin`,
          `The status of milestone ${milestoneIndex} on engagement ${engagementId} has been manually changed from ${oldStatus} to ${newStatus} by an administrator. Reason: ${reason}`,
          { engagementId, milestoneIndex, oldStatus, newStatus, reason },
        );
      }
    });

    this.logger.log(
      `Admin ${adminId} updated milestone ${milestoneIndex} on engagement ${engagementId} status from ${oldStatus} to ${newStatus}. Reason: ${reason}`,
    );

    return this.findOne(engagementId, milestoneIndex);
  }
}
