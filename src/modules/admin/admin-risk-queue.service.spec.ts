import { AdminRiskQueueService } from './admin-risk-queue.service';
import { AdminSubRole, UserRole } from '@prisma/client';

describe('AdminRiskQueueService (#614)', () => {
  const prisma: any = {
    systemConfig: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
    engagement: { findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    auditLog: { create: jest.fn() },
    $transaction: jest.fn(),
  };
  let svc: AdminRiskQueueService;

  beforeEach(() => {
    jest.clearAllMocks();
    svc = new AdminRiskQueueService(prisma);
    prisma.systemConfig.findUnique.mockResolvedValue({ key: 'ENGAGEMENT_RISK_REVIEW_THRESHOLD', value: '50' });
    prisma.user.findUnique.mockResolvedValue({ id: 'admin1', role: UserRole.ADMIN, adminSubRole: AdminSubRole.SUPER_ADMIN });
    prisma.$transaction.mockImplementation(async (fn: any) => fn(prisma));
  });

  it('lists engagements above threshold sorted by score', async () => {
    prisma.engagement.findMany.mockResolvedValue([
      { id: 'e1', riskScore: 90, totalAmount: 100n, status: 'PENDING_REVIEW', riskSignals: ['HIGH_AMOUNT'] },
    ]);
    const res = await svc.list();
    expect(res.threshold).toBe(50);
    expect(prisma.engagement.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { riskScore: { gte: 50 } },
      orderBy: [{ riskScore: 'desc' }, { createdAt: 'desc' }],
    }));
    expect(res.data[0].totalAmount).toBe('100');
  });

  it('approve action moves to PENDING_ACCEPTANCE and writes audit log', async () => {
    prisma.engagement.findUnique.mockResolvedValue({ id: 'e1', status: 'PENDING_REVIEW' });
    prisma.engagement.update.mockResolvedValue({ id: 'e1', status: 'PENDING_ACCEPTANCE', totalAmount: 1n, releasedAmount: 0n });
    await svc.act('admin1', 'e1', 'approve', 'looks ok');
    expect(prisma.engagement.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'PENDING_ACCEPTANCE', riskReviewNote: 'looks ok' }),
    }));
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'RISK_REVIEW_APPROVE', entityId: 'e1' }),
    }));
  });

  it('hold action keeps engagement in PENDING_REVIEW', async () => {
    prisma.engagement.findUnique.mockResolvedValue({ id: 'e1', status: 'PENDING_REVIEW' });
    prisma.engagement.update.mockResolvedValue({ id: 'e1', status: 'PENDING_REVIEW', totalAmount: 1n, releasedAmount: 0n });
    await svc.act('admin1', 'e1', 'hold', 'need more info');
    expect(prisma.engagement.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'PENDING_REVIEW' }),
    }));
  });

  it('reject action cancels engagement', async () => {
    prisma.engagement.findUnique.mockResolvedValue({ id: 'e1', status: 'PENDING_REVIEW' });
    prisma.engagement.update.mockResolvedValue({ id: 'e1', status: 'CANCELLED', totalAmount: 1n, releasedAmount: 0n });
    await svc.act('admin1', 'e1', 'reject', 'fraud');
    expect(prisma.engagement.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'CANCELLED' }),
    }));
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'RISK_REVIEW_REJECT' }),
    }));
  });

  it('rejects non-support/superadmin', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'admin2', role: UserRole.ADMIN, adminSubRole: AdminSubRole.FINANCE });
    await expect(svc.act('admin2', 'e1', 'approve', 'ok')).rejects.toThrow('Only support or superadmin');
  });
});
