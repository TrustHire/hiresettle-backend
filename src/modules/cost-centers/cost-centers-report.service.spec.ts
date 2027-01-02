import { CostCentersService } from './cost-centers.service';

describe('CostCentersService.getReport (#613)', () => {
  const prisma: any = {
    user: { findUnique: jest.fn() },
    companyMember: { findFirst: jest.fn() },
    engagement: { findMany: jest.fn() },
    costCenter: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
  };
  let svc: CostCentersService;

  beforeEach(() => {
    jest.clearAllMocks();
    svc = new CostCentersService(prisma);
    prisma.user.findUnique.mockResolvedValue({ id: 'c1', role: 'COMPANY' });
  });

  it('aggregates committed/released/refunded per cost center and asset', async () => {
    prisma.engagement.findMany.mockResolvedValue([
      {
        id: 'e1', costCenterId: 'cc1', tokenAddress: 'USDC:ISSUER', totalAmount: 1000n, releasedAmount: 400n,
        fundingRateUsd: 1, createdAt: new Date('2026-01-10'),
        costCenter: { id: 'cc1', name: 'Eng', code: 'ENG' },
        milestones: [{ refunds: [{ amount: 100n, status: 'COMPLETED' }] }],
      },
      {
        id: 'e2', costCenterId: 'cc1', tokenAddress: 'USDC:ISSUER', totalAmount: 500n, releasedAmount: 200n,
        fundingRateUsd: 1, createdAt: new Date('2026-01-15'),
        costCenter: { id: 'cc1', name: 'Eng', code: 'ENG' },
        milestones: [],
      },
    ]);

    const res: any = await svc.getReport('c1', 'c1', {});
    expect(res.data).toHaveLength(1);
    expect(res.data[0]).toMatchObject({
      costCenterCode: 'ENG',
      asset: 'USDC:ISSUER',
      committed: '1500',
      released: '600',
      refunded: '100',
    });
  });

  it('supports grouping by month', async () => {
    prisma.engagement.findMany.mockResolvedValue([
      {
        id: 'e1', costCenterId: 'cc1', tokenAddress: 'USDC:ISSUER', totalAmount: 1000n, releasedAmount: 100n,
        fundingRateUsd: 1, createdAt: new Date('2026-01-10'),
        costCenter: { id: 'cc1', name: 'Eng', code: 'ENG' }, milestones: [],
      },
      {
        id: 'e2', costCenterId: 'cc1', tokenAddress: 'USDC:ISSUER', totalAmount: 2000n, releasedAmount: 200n,
        fundingRateUsd: 1, createdAt: new Date('2026-02-10'),
        costCenter: { id: 'cc1', name: 'Eng', code: 'ENG' }, milestones: [],
      },
    ]);

    const res: any = await svc.getReport('c1', 'c1', { groupBy: 'month' });
    expect(res.data).toHaveLength(2);
    expect(res.data[0].month).toBe('2026-01');
    expect(res.data[1].month).toBe('2026-02');
  });

  it('returns csv when requested', async () => {
    prisma.engagement.findMany.mockResolvedValue([]);
    const res: any = await svc.getReport('c1', 'c1', { format: 'csv' });
    expect(res.format).toBe('csv');
    expect(res.content).toContain('costCenterId');
  });

  it('rejects non-owner/non-finance members', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'c1', role: 'COMPANY' });
    prisma.companyMember.findFirst.mockResolvedValue({ companyRole: 'MEMBER' });
    await expect(svc.getReport('u2', 'c1', {})).rejects.toThrow('Only owners and finance members');
  });
});
