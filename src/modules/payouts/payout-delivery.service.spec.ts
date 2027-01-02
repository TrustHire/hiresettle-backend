import { PayoutDeliveryService } from './payout-delivery.service';

describe('PayoutDeliveryService (#612 preferred payout asset)', () => {
  const prisma: any = {
    claimableBalance: { findUnique: jest.fn(), create: jest.fn() },
    milestone: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
    milestonePayout: { upsert: jest.fn() },
  };
  const stellar: any = {
    hasTrustline: jest.fn(),
    releaseMilestonePayment: jest.fn(),
    releaseMilestonePaymentTo: jest.fn(),
    findStrictSendPath: jest.fn(),
    sendStrictSendPathPayment: jest.fn(),
    getBackendAccountAddress: jest.fn(),
    createClaimableBalance: jest.fn(),
    stroopsToUsdc: jest.fn((v: bigint) => (Number(v) / 10_000_000).toString()),
  };
  const notifications: any = { notifyUser: jest.fn() };
  const config: any = { get: jest.fn((k: string, d?: any) => {
    if (k === 'ALLOWED_TOKENS') return 'USDC:ISSUER,EURC:ISSUER2';
    if (k === 'CLAIMABLE_BALANCE_RECLAIM_DAYS') return 90;
    return d;
  })};

  let svc: PayoutDeliveryService;
  beforeEach(() => {
    jest.clearAllMocks();
    svc = new PayoutDeliveryService(prisma, stellar, notifications, config);
    prisma.claimableBalance.findUnique.mockResolvedValue(null);
    prisma.milestone.findUnique.mockResolvedValue({
      amount: 1000n,
      engagement: { recruiterAddress: 'GREC', recruiterId: 'r1', tokenAddress: 'USDC:ISSUER' },
    });
    stellar.getBackendAccountAddress.mockReturnValue('GRELAY');
  });

  it('uses path payment when preferred asset differs and path found', async () => {
    prisma.user.findUnique.mockResolvedValue({ preferredPayoutAsset: 'EURC:ISSUER2', maxPayoutSlippageBps: 100 });
    stellar.hasTrustline.mockResolvedValue(true); // preferred asset trustline
    stellar.findStrictSendPath.mockResolvedValue({ destinationAmountStroops: 900n, path: [] });
    stellar.releaseMilestonePaymentTo.mockResolvedValue('release-tx');
    stellar.sendStrictSendPathPayment.mockResolvedValue('path-tx');

    const res = await svc.releaseMilestone('eng1', 0);

    expect(stellar.releaseMilestonePaymentTo).toHaveBeenCalledWith('eng1', 0, 'GRELAY');
    expect(stellar.sendStrictSendPathPayment).toHaveBeenCalledWith(expect.objectContaining({
      destination: 'GREC',
      sourceAsset: 'USDC:ISSUER',
      destAsset: 'EURC:ISSUER2',
      sourceAmountStroops: 1000n,
      destMinStroops: 891n, // 900 * (10000-100)/10000
    }));
    expect(prisma.milestonePayout.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        sourceAmount: '1000',
        deliveredAmount: '900',
        deliveredAsset: 'EURC:ISSUER2',
        pathUsed: true,
      }),
    }));
    expect(res).toMatchObject({ mode: 'path_payment', deliveredAsset: 'EURC:ISSUER2' });
  });

  it('falls back to original asset when no path exists', async () => {
    prisma.user.findUnique.mockResolvedValue({ preferredPayoutAsset: 'EURC:ISSUER2', maxPayoutSlippageBps: 100 });
    stellar.hasTrustline.mockImplementation((addr: string, asset: string) => Promise.resolve(asset === 'EURC:ISSUER2' || asset === 'USDC:ISSUER'));
    stellar.findStrictSendPath.mockResolvedValue(null);
    stellar.releaseMilestonePayment.mockResolvedValue('direct-tx');

    const res = await svc.releaseMilestone('eng1', 0);

    expect(stellar.sendStrictSendPathPayment).not.toHaveBeenCalled();
    expect(stellar.releaseMilestonePayment).toHaveBeenCalledWith('eng1', 0);
    expect(res).toMatchObject({ mode: 'direct', txHash: 'direct-tx' });
  });

  it('falls back to original asset when path payment fails (slippage exceeded at execution)', async () => {
    prisma.user.findUnique.mockResolvedValue({ preferredPayoutAsset: 'EURC:ISSUER2', maxPayoutSlippageBps: 50 });
    // preferred trustline yes, original trustline yes for fallback
    stellar.hasTrustline.mockResolvedValue(true);
    stellar.findStrictSendPath.mockResolvedValue({ destinationAmountStroops: 900n, path: [{ asset_type: 'native' }] });
    stellar.releaseMilestonePaymentTo.mockResolvedValue('release-tx');
    stellar.sendStrictSendPathPayment
      .mockRejectedValueOnce(new Error('op_too_few_offers / slippage exceeded'))
      .mockResolvedValueOnce('fallback-tx'); // fallback direct send of original asset

    const res = await svc.releaseMilestone('eng1', 0);

    expect(stellar.releaseMilestonePaymentTo).toHaveBeenCalledTimes(1); // no double release
    // fallback sends original asset from relay
    expect(stellar.sendStrictSendPathPayment).toHaveBeenLastCalledWith(expect.objectContaining({
      sourceAsset: 'USDC:ISSUER',
      destAsset: 'USDC:ISSUER',
      destMinStroops: 1000n,
    }));
    expect(res).toMatchObject({ mode: 'direct' });
  });

  it('falls back when preferred asset not in ALLOWED_TOKENS', async () => {
    prisma.user.findUnique.mockResolvedValue({ preferredPayoutAsset: 'BAD:TOKEN', maxPayoutSlippageBps: 100 });
    stellar.hasTrustline.mockResolvedValue(true);
    stellar.releaseMilestonePayment.mockResolvedValue('direct-tx');

    const res = await svc.releaseMilestone('eng1', 0);

    expect(stellar.findStrictSendPath).not.toHaveBeenCalled();
    expect(res).toMatchObject({ mode: 'direct' });
  });
});
