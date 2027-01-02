import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { AdminSubRole, EngagementStatus, UserRole } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';

const RISK_THRESHOLD_KEY = 'ENGAGEMENT_RISK_REVIEW_THRESHOLD';
const DEFAULT_RISK_THRESHOLD = 50;

@Injectable()
export class AdminRiskQueueService {
  constructor(private readonly prisma: PrismaService) {}

  private async getThreshold(): Promise<number> {
    const cfg = await this.prisma.systemConfig.findUnique({ where: { key: RISK_THRESHOLD_KEY } });
    const n = cfg ? Number(cfg.value) : NaN;
    return Number.isFinite(n) ? n : DEFAULT_RISK_THRESHOLD;
  }

  async getThresholdValue() {
    return { key: RISK_THRESHOLD_KEY, value: await this.getThreshold() };
  }

  private async assertCanAct(adminId: string) {
    const admin = await this.prisma.user.findUnique({ where: { id: adminId }, select: { id: true, role: true, adminSubRole: true } });
    if (!admin || admin.role !== UserRole.ADMIN) throw new ForbiddenException('Admin access required');
    const sub = admin.adminSubRole ?? AdminSubRole.SUPER_ADMIN;
    if (sub !== AdminSubRole.SUPER_ADMIN && sub !== AdminSubRole.SUPPORT) {
      throw new ForbiddenException('Only support or superadmin admins can review risk queue');
    }
    return admin;
  }

  async list() {
    const threshold = await this.getThreshold();
    const engagements = await this.prisma.engagement.findMany({
      where: { riskScore: { gte: threshold } },
      orderBy: [{ riskScore: 'desc' }, { createdAt: 'desc' }],
      select: {
        id: true,
        jobTitle: true,
        status: true,
        companyAddress: true,
        recruiterAddress: true,
        totalAmount: true,
        tokenAddress: true,
        riskScore: true,
        riskSignals: true,
        riskReviewedAt: true,
        riskReviewedBy: true,
        riskReviewNote: true,
        createdAt: true,
      },
    });
    return {
      threshold,
      data: engagements.map((e) => ({ ...e, totalAmount: e.totalAmount?.toString() })),
    };
  }

  async act(adminId: string, engagementId: string, action: 'approve' | 'hold' | 'reject', note: string) {
    if (!note || !note.trim()) throw new BadRequestException('Note is required');
    await this.assertCanAct(adminId);

    const engagement = await this.prisma.engagement.findUnique({ where: { id: engagementId } });
    if (!engagement) throw new NotFoundException('Engagement not found');

    const statusMap: Record<string, EngagementStatus> = {
      approve: EngagementStatus.PENDING_ACCEPTANCE,
      hold: EngagementStatus.PENDING_REVIEW,
      reject: EngagementStatus.CANCELLED,
    };
    const toStatus = statusMap[action];
    if (!toStatus) throw new BadRequestException('Invalid action');

    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await tx.engagement.update({
        where: { id: engagementId },
        data: {
          status: toStatus,
          riskReviewedAt: new Date(),
          riskReviewedBy: adminId,
          riskReviewNote: note.trim(),
        } as any,
      });

      await tx.auditLog.create({
        data: {
          entityType: 'Engagement',
          entityId: engagementId,
          action: `RISK_REVIEW_${action.toUpperCase()}`,
          oldValue: engagement.status,
          newValue: toStatus,
          reason: note.trim(),
          changedBy: adminId,
        },
      });

      return u;
    });

    return { ...updated, totalAmount: updated.totalAmount?.toString(), releasedAmount: updated.releasedAmount?.toString() };
  }
}
