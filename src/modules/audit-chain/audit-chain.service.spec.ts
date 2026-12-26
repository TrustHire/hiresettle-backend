import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StellarService } from '../../common/stellar/stellar.service';
import { DistributedLockService } from '../../common/lock/distributed-lock.service';
import { AuditChainService } from './audit-chain.service';
import { AuditChainTable, computeEntryHash, computeRootHash, GENESIS_HASH } from './audit-chain.util';

// ---------------------------------------------------------------------------
// In-memory fake of the three chained audit tables
// ---------------------------------------------------------------------------

type Row = Record<string, any> & {
  id: string;
  createdAt: Date;
  chainSeq: number | null;
  prevHash: string | null;
  hash: string | null;
};

const byCreatedThenId = (a: Row, b: Row) =>
  a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);

/**
 * Implements just the Prisma delegate calls AuditChainService makes, with the
 * same filtering/ordering semantics, so sealing and verification run for real.
 */
function makeDelegate(rows: Row[]) {
  const sealed = () => rows.filter((r) => r.chainSeq !== null).sort((a, b) => a.chainSeq! - b.chainSeq!);
  return {
    rows,
    findFirst: jest.fn(async () => {
      const s = sealed();
      const head = s[s.length - 1];
      return head ? { chainSeq: head.chainSeq, hash: head.hash } : null;
    }),
    findMany: jest.fn(async ({ where, take }: any) => {
      const result =
        where.chainSeq === null
          ? rows.filter((r) => r.chainSeq === null).sort(byCreatedThenId)
          : sealed().filter((r) => r.chainSeq! >= where.chainSeq.gte);
      return result.slice(0, take).map((r) => ({ ...r }));
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const row = rows.find((r) => r.id === where.id);
      if (!row) throw new Error(`row ${where.id} not found`);
      Object.assign(row, data);
      return { ...row };
    }),
    count: jest.fn(async () => rows.filter((r) => r.chainSeq === null).length),
  };
}

function makePrisma(seed: Partial<Record<AuditChainTable, Row[]>> = {}) {
  const prisma: any = {
    auditLog: makeDelegate(seed.auditLog ?? []),
    engagementAuditLog: makeDelegate(seed.engagementAuditLog ?? []),
    milestoneAuditLog: makeDelegate(seed.milestoneAuditLog ?? []),
    auditChainAnchor: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn(async ({ create }: any) => ({ id: 'anchor-1', createdAt: new Date(), ...create })),
    },
    $executeRaw: jest.fn().mockResolvedValue(1),
  };
  prisma.$transaction = jest.fn(async (fn: (tx: any) => unknown) => fn(prisma));
  return prisma;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const day = (n: number) => new Date(Date.UTC(2026, 11, n, 12));

const auditLogRow = (n: number, overrides: Partial<Row> = {}): Row => ({
  id: `log-${n}`,
  entityType: 'Engagement',
  entityId: `eng-${n}`,
  action: 'UPDATE',
  oldValue: { status: 'ACTIVE' },
  newValue: { status: 'COMPLETED' },
  reason: `reason ${n}`,
  changedBy: 'admin-1',
  createdAt: day(n),
  chainSeq: null,
  prevHash: null,
  hash: null,
  ...overrides,
});

const engagementLogRow = (n: number): Row => ({
  id: `eng-log-${n}`,
  engagementId: 'eng-1',
  fromStatus: 'PENDING',
  toStatus: 'ACTIVE',
  changedBy: 'company-1',
  reason: null,
  createdAt: day(n),
  chainSeq: null,
  prevHash: null,
  hash: null,
});

const milestoneLogRow = (n: number): Row => ({
  id: `ms-log-${n}`,
  milestoneId: 'ms-1',
  fromStatus: 'SUBMITTED',
  toStatus: 'CONFIRMED',
  changedBy: 'company-1',
  action: 'CONFIRM',
  details: { note: n },
  createdAt: day(n),
  chainSeq: null,
  prevHash: null,
  hash: null,
});

const SECRET = 'k'.repeat(32);

const mockStellar = { anchorHash: jest.fn() };
const mockLock = {
  withLock: jest.fn((_key: string, _ttl: number, fn: () => Promise<unknown>) => fn()),
};

async function build(prisma: any, config: Record<string, unknown> = {}) {
  const module = await Test.createTestingModule({
    providers: [
      AuditChainService,
      { provide: PrismaService, useValue: prisma },
      { provide: StellarService, useValue: mockStellar },
      { provide: DistributedLockService, useValue: mockLock },
      { provide: ConfigService, useValue: { get: jest.fn((key: string) => config[key]) } },
    ],
  }).compile();
  return module.get(AuditChainService);
}

/** A prisma fake with three audit rows, one engagement row and one milestone row, all already sealed. */
async function sealedFixture(config: Record<string, unknown> = {}) {
  const prisma = makePrisma({
    auditLog: [auditLogRow(1), auditLogRow(2), auditLogRow(3)],
    engagementAuditLog: [engagementLogRow(1)],
    milestoneAuditLog: [milestoneLogRow(1)],
  });
  const service = await build(prisma, config);
  await service.sealAll();
  const auditRows = () => [...prisma.auditLog.rows].sort((a: Row, b: Row) => a.chainSeq! - b.chainSeq!) as Row[];
  return { prisma, service, auditRows };
}

describe('AuditChainService', () => {
  let logError: jest.SpyInstance;
  let logInfo: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    mockStellar.anchorHash.mockReset();
    logError = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    logInfo = jest.spyOn(Logger.prototype, 'log').mockImplementation();
  });

  afterEach(() => {
    logError.mockRestore();
    logInfo.mockRestore();
  });

  // ── sealAll ──────────────────────────────────────────────────────────

  describe('sealAll', () => {
    it('assigns contiguous chainSeq in createdAt order and links each hash to the previous one', async () => {
      // Inserted out of order: sealing must follow createdAt, not insertion order.
      const prisma = makePrisma({ auditLog: [auditLogRow(3), auditLogRow(1), auditLogRow(2)] });
      const service = await build(prisma);

      const result = await service.sealAll();

      expect(result).toEqual({ auditLog: 3, engagementAuditLog: 0, milestoneAuditLog: 0 });
      const rows = [...prisma.auditLog.rows].sort((a: Row, b: Row) => a.chainSeq! - b.chainSeq!);
      expect(rows.map((r: Row) => [r.id, r.chainSeq])).toEqual([
        ['log-1', 1],
        ['log-2', 2],
        ['log-3', 3],
      ]);
      expect(rows[0].prevHash).toBe(GENESIS_HASH);
      expect(rows[1].prevHash).toBe(rows[0].hash);
      expect(rows[2].prevHash).toBe(rows[1].hash);
      for (const row of rows) {
        expect(row.hash).toBe(computeEntryHash('auditLog', row, row.prevHash));
      }
    });

    it('breaks createdAt ties by id', async () => {
      const sameTime = day(5);
      const prisma = makePrisma({
        auditLog: [auditLogRow(2, { id: 'b', createdAt: sameTime }), auditLogRow(1, { id: 'a', createdAt: sameTime })],
      });
      await (await build(prisma)).sealAll();
      const a = prisma.auditLog.rows.find((r: Row) => r.id === 'a');
      const b = prisma.auditLog.rows.find((r: Row) => r.id === 'b');
      expect([a.chainSeq, b.chainSeq]).toEqual([1, 2]);
    });

    it('seals every table, each as its own chain', async () => {
      const prisma = makePrisma({
        auditLog: [auditLogRow(1)],
        engagementAuditLog: [engagementLogRow(1), engagementLogRow(2)],
        milestoneAuditLog: [milestoneLogRow(1)],
      });
      const result = await (await build(prisma)).sealAll();

      expect(result).toEqual({ auditLog: 1, engagementAuditLog: 2, milestoneAuditLog: 1 });
      expect(prisma.engagementAuditLog.rows[0].hash).toBe(
        computeEntryHash('engagementAuditLog', prisma.engagementAuditLog.rows[0], GENESIS_HASH),
      );
      expect(prisma.milestoneAuditLog.rows[0].prevHash).toBe(GENESIS_HASH);
    });

    it('takes a per-table Postgres advisory lock inside the transaction', async () => {
      const prisma = makePrisma({ auditLog: [auditLogRow(1)] });
      await (await build(prisma)).sealAll();

      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 60_000 });
      const lockKeys = prisma.$executeRaw.mock.calls.map((call: unknown[]) => call[1]);
      expect(lockKeys).toEqual(['audit-chain:auditLog', 'audit-chain:engagementAuditLog', 'audit-chain:milestoneAuditLog']);
    });

    it('continues an existing chain from its head and leaves sealed rows untouched', async () => {
      const prisma = makePrisma({ auditLog: [auditLogRow(1), auditLogRow(2)] });
      const service = await build(prisma);
      await service.sealAll();
      const before = prisma.auditLog.rows.map((r: Row) => ({ ...r }));

      prisma.auditLog.rows.push(auditLogRow(3));
      const result = await service.sealAll();

      expect(result.auditLog).toBe(1);
      const third = prisma.auditLog.rows.find((r: Row) => r.id === 'log-3');
      const second = prisma.auditLog.rows.find((r: Row) => r.id === 'log-2');
      expect(third.chainSeq).toBe(3);
      expect(third.prevHash).toBe(second.hash);
      expect(prisma.auditLog.rows.slice(0, 2)).toEqual(before);
    });

    it('is a no-op when nothing is pending', async () => {
      const prisma = makePrisma();
      const result = await (await build(prisma)).sealAll();
      expect(result).toEqual({ auditLog: 0, engagementAuditLog: 0, milestoneAuditLog: 0 });
      expect(prisma.auditLog.update).not.toHaveBeenCalled();
    });

    it('keeps sealing in batches until fewer than a full batch (500) is left', async () => {
      const rows = Array.from({ length: 501 }, (_, i) =>
        auditLogRow(i, { id: `log-${String(i).padStart(4, '0')}`, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)) }),
      );
      const prisma = makePrisma({ auditLog: rows });

      const result = await (await build(prisma)).sealAll();

      expect(result.auditLog).toBe(501);
      // Batch 1 (500 rows) + batch 2 (1 row) for auditLog, plus one batch per other table.
      expect(prisma.$transaction).toHaveBeenCalledTimes(4);
      const last = prisma.auditLog.rows.find((r: Row) => r.id === 'log-0500');
      expect(last.chainSeq).toBe(501);
    });

    it('uses an HMAC chain when AUDIT_CHAIN_HMAC_KEY is configured', async () => {
      const prisma = makePrisma({ auditLog: [auditLogRow(1)] });
      await (await build(prisma, { AUDIT_CHAIN_HMAC_KEY: SECRET })).sealAll();
      const row = prisma.auditLog.rows[0];
      expect(row.hash).toBe(computeEntryHash('auditLog', row, GENESIS_HASH, SECRET));
      expect(row.hash).not.toBe(computeEntryHash('auditLog', row, GENESIS_HASH));
    });

    it('sealAllScheduled runs sealAll under the distributed cron lock', async () => {
      const prisma = makePrisma({ auditLog: [auditLogRow(1)] });
      const service = await build(prisma);
      const spy = jest.spyOn(service, 'sealAll');

      await service.sealAllScheduled();

      expect(mockLock.withLock).toHaveBeenCalledWith('cron:audit-chain-seal', 5 * 60 * 1000, expect.any(Function));
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  // ── verify ───────────────────────────────────────────────────────────

  describe('verify', () => {
    it('reports an intact chain as valid', async () => {
      const { service, auditRows } = await sealedFixture();

      const report = await service.verify();

      expect(report.valid).toBe(true);
      expect(report.firstBrokenLink).toBeNull();
      expect(report.latestAnchor).toBeNull();
      expect(report.checkedAt).toBeInstanceOf(Date);
      const audit = report.chains.find((c) => c.table === 'auditLog')!;
      expect(audit).toEqual({
        table: 'auditLog',
        valid: true,
        verifiedEntries: 3,
        unsealedEntries: 0,
        head: { chainSeq: 3, hash: auditRows()[2].hash },
        firstBrokenLink: null,
      });
      expect(report.chains.map((c) => c.verifiedEntries)).toEqual([3, 1, 1]);
    });

    it('reports an empty chain as valid with no head', async () => {
      const report = await (await build(makePrisma())).verify();
      expect(report.valid).toBe(true);
      expect(report.chains.every((c) => c.head === null && c.verifiedEntries === 0)).toBe(true);
    });

    it('counts unsealed rows without treating them as broken', async () => {
      const { prisma, service } = await sealedFixture();
      prisma.auditLog.rows.push(auditLogRow(4));

      const report = await service.verify();

      expect(report.valid).toBe(true);
      const audit = report.chains.find((c) => c.table === 'auditLog')!;
      expect(audit.unsealedEntries).toBe(1);
      expect(audit.verifiedEntries).toBe(3);
    });

    it('fails when one field of a sealed row is changed', async () => {
      const { service, auditRows } = await sealedFixture();
      expect((await service.verify()).valid).toBe(true);

      const tampered = auditRows()[1];
      tampered.reason = 'quietly rewritten';

      const report = await service.verify();

      expect(report.valid).toBe(false);
      expect(report.firstBrokenLink).toEqual({
        table: 'auditLog',
        chainSeq: 2,
        id: tampered.id,
        reason: 'HASH_MISMATCH',
        expected: computeEntryHash('auditLog', tampered, tampered.prevHash!),
        actual: tampered.hash,
      });
      const audit = report.chains.find((c) => c.table === 'auditLog')!;
      expect(audit.valid).toBe(false);
      expect(audit.verifiedEntries).toBe(1);
      expect(audit.head).toEqual({ chainSeq: 1, hash: auditRows()[0].hash });
    });

    it('fails at the next row when an edited row also has its hash recomputed', async () => {
      const { service, auditRows } = await sealedFixture();
      const row = auditRows()[0];
      row.action = 'DELETE';
      row.hash = computeEntryHash('auditLog', row, row.prevHash!);

      const report = await service.verify();

      expect(report.firstBrokenLink).toMatchObject({ table: 'auditLog', chainSeq: 2, reason: 'PREV_HASH_MISMATCH' });
    });

    it('with an HMAC key, fails when the attacker re-hashes the tail row without the key', async () => {
      const { service, auditRows } = await sealedFixture({ AUDIT_CHAIN_HMAC_KEY: SECRET });
      const last = auditRows()[2];
      last.reason = 'rewritten';
      last.hash = computeEntryHash('auditLog', last, last.prevHash!); // no secret available

      const report = await service.verify();

      expect(report.firstBrokenLink).toMatchObject({ table: 'auditLog', chainSeq: 3, reason: 'HASH_MISMATCH' });
    });

    it('reports PREV_HASH_MISMATCH when a link pointer is altered', async () => {
      const { service, auditRows } = await sealedFixture();
      auditRows()[1].prevHash = 'f'.repeat(64);

      const report = await service.verify();

      expect(report.firstBrokenLink).toMatchObject({
        chainSeq: 2,
        reason: 'PREV_HASH_MISMATCH',
        expected: auditRows()[0].hash,
        actual: 'f'.repeat(64),
      });
    });

    it('reports SEQUENCE_GAP when a sealed row is deleted', async () => {
      const { prisma, service } = await sealedFixture();
      const i = prisma.auditLog.rows.findIndex((r: Row) => r.chainSeq === 2);
      prisma.auditLog.rows.splice(i, 1);

      const report = await service.verify();

      expect(report.firstBrokenLink).toEqual({
        table: 'auditLog',
        chainSeq: 2,
        id: null,
        reason: 'SEQUENCE_GAP',
        actual: '3',
      });
    });

    it('reports the earliest broken link across all chains', async () => {
      const { prisma, service, auditRows } = await sealedFixture();
      auditRows()[2].reason = 'tampered at seq 3';
      prisma.engagementAuditLog.rows[0].toStatus = 'CANCELLED'; // seq 1

      const report = await service.verify();

      expect(report.chains.filter((c) => !c.valid)).toHaveLength(2);
      expect(report.firstBrokenLink).toMatchObject({ table: 'engagementAuditLog', chainSeq: 1 });
    });

    it('verifies only the requested tables', async () => {
      const { prisma, service } = await sealedFixture();
      prisma.engagementAuditLog.rows[0].toStatus = 'CANCELLED';

      const report = await service.verify(['auditLog']);

      expect(report.chains.map((c) => c.table)).toEqual(['auditLog']);
      expect(report.valid).toBe(true);
      expect(prisma.engagementAuditLog.count).not.toHaveBeenCalled();
    });

    describe('against the latest daily anchor', () => {
      const anchorFor = (heads: Record<string, { chainSeq: number; hash: string }>) => ({
        id: 'anchor-1',
        day: new Date('2026-12-21T00:00:00Z'),
        rootHash: computeRootHash(heads),
        heads,
        txHash: 'stellar-tx-1',
      });

      it('passes when the anchored head still matches and exposes the anchor', async () => {
        const { prisma, service, auditRows } = await sealedFixture();
        const anchor = anchorFor({ auditLog: { chainSeq: 2, hash: auditRows()[1].hash! } });
        prisma.auditChainAnchor.findFirst.mockResolvedValue(anchor);

        const report = await service.verify();

        expect(prisma.auditChainAnchor.findFirst).toHaveBeenCalledWith({ orderBy: { day: 'desc' } });
        expect(report.valid).toBe(true);
        expect(report.latestAnchor).toEqual({ day: anchor.day, rootHash: anchor.rootHash, txHash: 'stellar-tx-1' });
      });

      it('fails with ANCHOR_MISMATCH when the whole chain was rebuilt after anchoring', async () => {
        const { prisma, service, auditRows } = await sealedFixture();
        prisma.auditChainAnchor.findFirst.mockResolvedValue(
          anchorFor({ auditLog: { chainSeq: 3, hash: auditRows()[2].hash! } }),
        );
        // Without an HMAC key, an attacker can rewrite the tail and re-hash it consistently.
        const last = auditRows()[2];
        const originalHash = last.hash;
        last.reason = 'rewritten';
        last.hash = computeEntryHash('auditLog', last, last.prevHash!);

        const report = await service.verify();

        expect(report.firstBrokenLink).toEqual({
          table: 'auditLog',
          chainSeq: 3,
          id: last.id,
          reason: 'ANCHOR_MISMATCH',
          expected: originalHash,
          actual: last.hash,
        });
      });

      it('fails with ANCHOR_MISMATCH when the chain was truncated below the anchored head', async () => {
        const { prisma, service, auditRows } = await sealedFixture();
        const anchoredHash = auditRows()[2].hash!;
        prisma.auditChainAnchor.findFirst.mockResolvedValue(anchorFor({ auditLog: { chainSeq: 3, hash: anchoredHash } }));
        const i = prisma.auditLog.rows.findIndex((r: Row) => r.chainSeq === 3);
        prisma.auditLog.rows.splice(i, 1);

        const report = await service.verify();

        expect(report.firstBrokenLink).toEqual({
          table: 'auditLog',
          chainSeq: 3,
          id: null,
          reason: 'ANCHOR_MISMATCH',
          expected: anchoredHash,
          actual: null,
        });
      });

      it('accepts an anchored empty chain (chainSeq 0)', async () => {
        const prisma = makePrisma();
        prisma.auditChainAnchor.findFirst.mockResolvedValue(
          anchorFor({ auditLog: { chainSeq: 0, hash: GENESIS_HASH } }),
        );
        const report = await (await build(prisma)).verify();
        expect(report.valid).toBe(true);
      });
    });

    it('stores the result as the last report', async () => {
      const { service } = await sealedFixture();
      expect(service.getLastReport()).toBeNull();
      const report = await service.verify();
      expect(service.getLastReport()).toBe(report);
    });

    describe('verifyScheduled', () => {
      it('logs success when every chain is intact', async () => {
        const { service } = await sealedFixture();
        await service.verifyScheduled();

        expect(mockLock.withLock).toHaveBeenCalledWith('cron:audit-chain-verify', 60 * 60 * 1000, expect.any(Function));
        expect(logInfo).toHaveBeenCalledWith('Audit chains verified: all intact');
        expect(logError).not.toHaveBeenCalled();
      });

      it('logs the first broken link as an error', async () => {
        const { service, auditRows } = await sealedFixture();
        auditRows()[1].reason = 'tampered';

        await service.verifyScheduled();

        expect(logError).toHaveBeenCalledWith('AUDIT CHAIN BROKEN: auditLog at chainSeq 2 (id log-2): HASH_MISMATCH');
      });

      it('names a missing row in the error log', async () => {
        const { prisma, service } = await sealedFixture();
        prisma.auditLog.rows.splice(prisma.auditLog.rows.findIndex((r: Row) => r.chainSeq === 1), 1);

        await service.verifyScheduled();

        expect(logError).toHaveBeenCalledWith('AUDIT CHAIN BROKEN: auditLog at chainSeq 1 (id missing): SEQUENCE_GAP');
      });
    });
  });

  // ── anchorDailyRoot ──────────────────────────────────────────────────

  describe('anchorDailyRoot', () => {
    const NOW = new Date('2026-12-22T18:30:00.000Z');
    const DAY = new Date('2026-12-22T00:00:00.000Z');

    it('seals pending rows, then stores the root over every head without publishing when anchoring is disabled', async () => {
      const prisma = makePrisma({ auditLog: [auditLogRow(1), auditLogRow(2)] });
      const service = await build(prisma);

      const anchor = await service.anchorDailyRoot(NOW);

      const head = prisma.auditLog.rows.find((r: Row) => r.chainSeq === 2);
      const heads = {
        auditLog: { chainSeq: 2, hash: head.hash },
        engagementAuditLog: { chainSeq: 0, hash: GENESIS_HASH },
        milestoneAuditLog: { chainSeq: 0, hash: GENESIS_HASH },
      };
      const rootHash = computeRootHash(heads);

      expect(mockStellar.anchorHash).not.toHaveBeenCalled();
      expect(prisma.auditChainAnchor.findUnique).toHaveBeenCalledWith({ where: { day: DAY } });
      expect(prisma.auditChainAnchor.upsert).toHaveBeenCalledWith({
        where: { day: DAY },
        create: { day: DAY, rootHash, heads, txHash: null },
        update: { rootHash, heads, txHash: null },
      });
      expect(anchor).toMatchObject({ day: DAY, rootHash, txHash: null });
    });

    it.each([true, 'true'])('publishes the root on Stellar when AUDIT_CHAIN_ANCHOR_ENABLED is %p', async (enabled) => {
      const prisma = makePrisma({ milestoneAuditLog: [milestoneLogRow(1)] });
      const service = await build(prisma, { AUDIT_CHAIN_ANCHOR_ENABLED: enabled });
      mockStellar.anchorHash.mockResolvedValue('stellar-tx-hash');

      const anchor = await service.anchorDailyRoot(NOW);

      const rootHash = prisma.auditChainAnchor.upsert.mock.calls[0][0].create.rootHash;
      expect(mockStellar.anchorHash).toHaveBeenCalledWith('hs_audit_root', rootHash);
      expect(anchor).toMatchObject({ rootHash, txHash: 'stellar-tx-hash' });
    });

    it('does not re-anchor a day that already has a Stellar transaction', async () => {
      const prisma = makePrisma({ auditLog: [auditLogRow(1)] });
      const existing = { id: 'anchor-0', day: DAY, rootHash: 'r', heads: {}, txHash: 'already-anchored' };
      prisma.auditChainAnchor.findUnique.mockResolvedValue(existing);
      const service = await build(prisma, { AUDIT_CHAIN_ANCHOR_ENABLED: true });

      await expect(service.anchorDailyRoot(NOW)).resolves.toBe(existing);
      expect(mockStellar.anchorHash).not.toHaveBeenCalled();
      expect(prisma.auditChainAnchor.upsert).not.toHaveBeenCalled();
    });

    it('retries publishing for a day stored without a transaction', async () => {
      const prisma = makePrisma({ auditLog: [auditLogRow(1)] });
      prisma.auditChainAnchor.findUnique.mockResolvedValue({ id: 'anchor-0', day: DAY, rootHash: 'r', heads: {}, txHash: null });
      mockStellar.anchorHash.mockResolvedValue('retry-tx');
      const service = await build(prisma, { AUDIT_CHAIN_ANCHOR_ENABLED: 'true' });

      await service.anchorDailyRoot(NOW);

      expect(mockStellar.anchorHash).toHaveBeenCalledTimes(1);
      expect(prisma.auditChainAnchor.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: expect.objectContaining({ txHash: 'retry-tx' }) }),
      );
    });

    it('propagates a Stellar failure without storing an anchor', async () => {
      const prisma = makePrisma({ auditLog: [auditLogRow(1)] });
      mockStellar.anchorHash.mockRejectedValue(new Error('horizon down'));
      const service = await build(prisma, { AUDIT_CHAIN_ANCHOR_ENABLED: true });

      await expect(service.anchorDailyRoot(NOW)).rejects.toThrow('horizon down');
      expect(prisma.auditChainAnchor.upsert).not.toHaveBeenCalled();
    });

    it('an anchor it produces is accepted by verify', async () => {
      const prisma = makePrisma({ auditLog: [auditLogRow(1), auditLogRow(2)] });
      const service = await build(prisma);
      const anchor = await service.anchorDailyRoot(NOW);
      prisma.auditChainAnchor.findFirst.mockResolvedValue(anchor);

      expect((await service.verify()).valid).toBe(true);
    });

    it('defaults to the current day', async () => {
      const prisma = makePrisma();
      const service = await build(prisma);
      jest.useFakeTimers({ now: NOW });
      try {
        await service.anchorDailyRoot();
        expect(prisma.auditChainAnchor.findUnique).toHaveBeenCalledWith({ where: { day: DAY } });
      } finally {
        jest.useRealTimers();
      }
    });

    describe('anchorScheduled', () => {
      it('anchors under the distributed cron lock', async () => {
        const prisma = makePrisma();
        const service = await build(prisma);
        await service.anchorScheduled();

        expect(mockLock.withLock).toHaveBeenCalledWith('cron:audit-chain-anchor', 30 * 60 * 1000, expect.any(Function));
        expect(prisma.auditChainAnchor.upsert).toHaveBeenCalledTimes(1);
      });

      it('logs and swallows anchoring failures so the cron keeps running', async () => {
        const prisma = makePrisma({ auditLog: [auditLogRow(1)] });
        mockStellar.anchorHash.mockRejectedValue(new Error('horizon down'));
        const service = await build(prisma, { AUDIT_CHAIN_ANCHOR_ENABLED: true });

        await expect(service.anchorScheduled()).resolves.toBeUndefined();
        expect(logError).toHaveBeenCalledWith('Audit chain anchoring failed: horizon down');
      });
    });
  });
});
