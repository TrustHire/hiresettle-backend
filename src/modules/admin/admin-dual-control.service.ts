import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { AdminActionRequestStatus, AdminActionType, UserRole } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';

const THRESHOLD_KEY = 'DUAL_CONTROL_THRESHOLD_STROOPS';
const DEFAULT_THRESHOLD = 10_000_000_000n; // 1000 USDC (7 decimals) default

@Injectable()
export class AdminDualControlService {
  constructor(private readonly prisma: PrismaService) {}

  async getThreshold(): Promise<bigint> {
    const cfg = await this.prisma.systemConfig.findUnique({ where: { key: THRESHOLD_KEY } });
    if (!cfg) return DEFAULT_THRESHOLD;
    try {
      return BigInt(cfg.value);
    } catch {
      return DEFAULT_THRESHOLD;
    }
  }

  async requiresDualControl(amount: bigint | number | string | null | undefined): Promise<boolean> {
    if (amount === null || amount === undefined) return false;
    const threshold = await this.getThreshold();
    return BigInt(amount) >= threshold;
  }

  private async assertAdmin(adminId: string) {
    const admin = await this.prisma.user.findUnique({ where: { id: adminId }, select: { id: true, role: true } });
    if (!admin || admin.role !== UserRole.ADMIN) throw new ForbiddenException('Admin access required');
    return admin;
  }

  async createRequest(params: {
    actionType: AdminActionType;
    requestedById: string;
    targetType: string;
    targetId: string;
    amount?: bigint | null;
    reason: string;
    payload?: any;
  }) {
    await this.assertAdmin(params.requestedById);
    if (!params.reason?.trim()) throw new BadRequestException('Reason is required');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const request = await this.prisma.$transaction(async (tx) => {
      const created = await (tx as any).adminActionRequest.create({
        data: {
          actionType: params.actionType,
          status: AdminActionRequestStatus.PENDING,
          requestedById: params.requestedById,
          targetType: params.targetType,
          targetId: params.targetId,
          amount: params.amount ?? null,
          reason: params.reason.trim(),
          payload: params.payload ?? undefined,
          expiresAt,
        },
      });
      await tx.auditLog.create({
        data: {
          entityType: 'AdminActionRequest',
          entityId: created.id,
          action: `DUAL_CONTROL_REQUESTED_${params.actionType}`,
          oldValue: null,
          newValue: AdminActionRequestStatus.PENDING,
          reason: params.reason.trim(),
          changedBy: params.requestedById,
        },
      });
      return created;
    });

    return this.serialize(request);
  }

  async listPending() {
    await this.expireStale();
    const rows = await (this.prisma as any).adminActionRequest.findMany({
      where: { status: AdminActionRequestStatus.PENDING },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r: any) => this.serialize(r));
  }

  async approve(adminId: string, requestId: string, note?: string) {
    await this.assertAdmin(adminId);
    await this.expireStale();
    const req = await (this.prisma as any).adminActionRequest.findUnique({ where: { id: requestId } });
    if (!req) throw new NotFoundException('Action request not found');
    if (req.status !== AdminActionRequestStatus.PENDING) throw new BadRequestException(`Request is ${req.status}`);
    if (new Date(req.expiresAt).getTime() <= Date.now()) {
      await this.markExpired(req.id);
      throw new BadRequestException('Request has expired');
    }
    if (req.requestedById === adminId) {
      throw new ForbiddenException('The requesting admin cannot approve their own request');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await (tx as any).adminActionRequest.update({
        where: { id: requestId },
        data: {
          status: AdminActionRequestStatus.APPROVED,
          approvedById: adminId,
          decisionNote: note?.trim() || null,
          decidedAt: new Date(),
        },
      });
      await tx.auditLog.create({
        data: {
          entityType: 'AdminActionRequest',
          entityId: requestId,
          action: `DUAL_CONTROL_APPROVED_${req.actionType}`,
          oldValue: JSON.stringify({ status: req.status, requestedById: req.requestedById }),
          newValue: JSON.stringify({ status: AdminActionRequestStatus.APPROVED, requestedById: req.requestedById, approvedById: adminId }),
          reason: note?.trim() || `Approved by second admin (${adminId})`,
          changedBy: adminId,
        },
      });
      return u;
    });
    return this.serialize(updated);
  }

  async reject(adminId: string, requestId: string, note: string) {
    await this.assertAdmin(adminId);
    if (!note?.trim()) throw new BadRequestException('Note is required');
    await this.expireStale();
    const req = await (this.prisma as any).adminActionRequest.findUnique({ where: { id: requestId } });
    if (!req) throw new NotFoundException('Action request not found');
    if (req.status !== AdminActionRequestStatus.PENDING) throw new BadRequestException(`Request is ${req.status}`);
    if (new Date(req.expiresAt).getTime() <= Date.now()) {
      await this.markExpired(req.id);
      throw new BadRequestException('Request has expired');
    }
    if (req.requestedById === adminId) {
      throw new ForbiddenException('The requesting admin cannot reject/approve their own request');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await (tx as any).adminActionRequest.update({
        where: { id: requestId },
        data: {
          status: AdminActionRequestStatus.REJECTED,
          approvedById: adminId,
          decisionNote: note.trim(),
          decidedAt: new Date(),
        },
      });
      await tx.auditLog.create({
        data: {
          entityType: 'AdminActionRequest',
          entityId: requestId,
          action: `DUAL_CONTROL_REJECTED_${req.actionType}`,
          oldValue: JSON.stringify({ status: req.status, requestedById: req.requestedById }),
          newValue: JSON.stringify({ status: AdminActionRequestStatus.REJECTED, requestedById: req.requestedById, rejectedById: adminId }),
          reason: note.trim(),
          changedBy: adminId,
        },
      });
      return u;
    });
    return this.serialize(updated);
  }

  async markExecuted(requestId: string) {
    return (this.prisma as any).adminActionRequest.update({
      where: { id: requestId },
      data: { executedAt: new Date() },
    });
  }

  async expireStale() {
    await (this.prisma as any).adminActionRequest.updateMany({
      where: { status: AdminActionRequestStatus.PENDING, expiresAt: { lte: new Date() } },
      data: { status: AdminActionRequestStatus.EXPIRED, decidedAt: new Date() },
    });
  }

  private async markExpired(id: string) {
    await (this.prisma as any).adminActionRequest.update({
      where: { id },
      data: { status: AdminActionRequestStatus.EXPIRED, decidedAt: new Date() },
    });
  }

  private serialize(r: any) {
    return { ...r, amount: r.amount?.toString?.() ?? r.amount ?? null };
  }
}
