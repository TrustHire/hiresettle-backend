import { AdminDualControlService } from './admin-dual-control.service';
import { AdminActionRequestStatus, AdminActionType, UserRole } from '@prisma/client';

describe('AdminDualControlService (#615)', () => {
  const prisma: any = {
    systemConfig: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
    adminActionRequest: { create: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    auditLog: { create: jest.fn() },
    $transaction: jest.fn(),
  };
  let svc: AdminDualControlService;

  beforeEach(() => {
    jest.clearAllMocks();
    svc = new AdminDualControlService(prisma);
    prisma.systemConfig.findUnique.mockResolvedValue({ key: 'DUAL_CONTROL_THRESHOLD_STROOPS', value: '1000' });
    prisma.user.findUnique.mockResolvedValue({ id: 'admin1', role: UserRole.ADMIN });
    prisma.$transaction.mockImplementation(async (fn: any) => fn(prisma));
  });

  it('requires dual control at/above threshold', async () => {
    await expect(svc.requiresDualControl(1000n)).resolves.toBe(true);
    await expect(svc.requiresDualControl(999n)).resolves.toBe(false);
  });

  it('creates pending request with 24h expiry and audit log', async () => {
    prisma.adminActionRequest.create.mockImplementation(async ({ data }: any) => ({ id: 'r1', ...data }));
    const res = await svc.createRequest({
      actionType: AdminActionType.REFUND,
      requestedById: 'admin1',
      targetType: 'Milestone',
      targetId: 'm1',
      amount: 5000n,
      reason: 'manual refund',
    });
    expect(res.status).toBe(AdminActionRequestStatus.PENDING);
    const expiry = new Date(res.expiresAt).getTime() - Date.now();
    expect(expiry).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(expiry).toBeLessThan(25 * 60 * 60 * 1000);
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'DUAL_CONTROL_REQUESTED_REFUND', changedBy: 'admin1' }),
    }));
  });

  it('prevents requesting admin from approving own request', async () => {
    prisma.adminActionRequest.findUnique.mockResolvedValue({
      id: 'r1', status: AdminActionRequestStatus.PENDING, requestedById: 'admin1', actionType: AdminActionType.REFUND,
      expiresAt: new Date(Date.now() + 60_000),
    });
    await expect(svc.approve('admin1', 'r1')).rejects.toThrow('cannot approve their own request');
  });

  it('approves with a different admin and records both admins in audit log', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'admin2', role: UserRole.ADMIN });
    prisma.adminActionRequest.findUnique.mockResolvedValue({
      id: 'r1', status: AdminActionRequestStatus.PENDING, requestedById: 'admin1', actionType: AdminActionType.FORCE_RELEASE,
      expiresAt: new Date(Date.now() + 60_000),
    });
    prisma.adminActionRequest.update.mockImplementation(async ({ data }: any) => ({ id: 'r1', requestedById: 'admin1', actionType: AdminActionType.FORCE_RELEASE, ...data }));
    const res = await svc.approve('admin2', 'r1', 'ok');
    expect(res.status).toBe(AdminActionRequestStatus.APPROVED);
    const audit = prisma.auditLog.create.mock.calls[0][0].data;
    expect(audit.action).toBe('DUAL_CONTROL_APPROVED_FORCE_RELEASE');
    expect(audit.changedBy).toBe('admin2');
    expect(audit.newValue).toContain('admin1');
    expect(audit.newValue).toContain('admin2');
  });

  it('expires stale pending requests', async () => {
    prisma.adminActionRequest.findUnique.mockResolvedValue({
      id: 'r1', status: AdminActionRequestStatus.PENDING, requestedById: 'admin1', actionType: AdminActionType.REFUND,
      expiresAt: new Date(Date.now() - 1000),
    });
    await expect(svc.approve('admin2', 'r1')).rejects.toThrow('expired');
    expect(prisma.adminActionRequest.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: AdminActionRequestStatus.EXPIRED }),
    }));
  });
});
