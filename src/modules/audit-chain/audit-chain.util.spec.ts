import { createHash, createHmac } from 'crypto';
import {
  AUDIT_CHAIN_TABLES,
  AuditChainTable,
  canonicalJson,
  computeEntryHash,
  computeRootHash,
  GENESIS_HASH,
} from './audit-chain.util';

const SECRET = 'a'.repeat(32);

const auditRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'log-1',
  entityType: 'Engagement',
  entityId: 'eng-1',
  action: 'UPDATE',
  oldValue: { status: 'ACTIVE' },
  newValue: { status: 'COMPLETED' },
  reason: 'Milestones all confirmed',
  changedBy: 'user-1',
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  ...overrides,
});

/** Independent re-implementation of the documented formula, so the test does not just mirror the code. */
function expectedHash(table: AuditChainTable, row: Record<string, unknown>, prevHash: string, secret?: string) {
  const content: Record<string, unknown> = {};
  for (const field of AUDIT_CHAIN_TABLES[table]) content[field] = row[field];
  const payload = `${prevHash}|${table}|${canonicalJson(content)}`;
  return secret
    ? createHmac('sha256', secret).update(payload).digest('hex')
    : createHash('sha256').update(payload).digest('hex');
}

describe('audit-chain.util', () => {
  describe('constants', () => {
    it('GENESIS_HASH is 64 zero hex characters', () => {
      expect(GENESIS_HASH).toBe('0'.repeat(64));
    });

    it('every chained table hashes its id and createdAt', () => {
      for (const fields of Object.values(AUDIT_CHAIN_TABLES)) {
        expect(fields).toEqual(expect.arrayContaining(['id', 'createdAt']));
      }
    });
  });

  describe('canonicalJson', () => {
    it('sorts object keys at every depth', () => {
      expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    });

    it('is independent of key insertion order', () => {
      expect(canonicalJson({ x: 1, y: [1, 2], z: 'q' })).toBe(canonicalJson({ z: 'q', y: [1, 2], x: 1 }));
    });

    it('serialises Dates as ISO strings and BigInts as strings', () => {
      expect(canonicalJson({ at: new Date('2026-01-02T03:04:05.006Z'), n: 12345678901234567890n })).toBe(
        '{"at":"2026-01-02T03:04:05.006Z","n":"12345678901234567890"}',
      );
    });

    it('maps undefined and null to null, including inside arrays', () => {
      expect(canonicalJson({ a: undefined, b: null, c: [undefined, 1] })).toBe('{"a":null,"b":null,"c":[null,1]}');
      expect(canonicalJson(undefined)).toBe('null');
    });

    it('keeps array order (order is meaningful)', () => {
      expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]');
      expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
    });

    it('passes primitives through', () => {
      expect(canonicalJson('s')).toBe('"s"');
      expect(canonicalJson(42)).toBe('42');
      expect(canonicalJson(true)).toBe('true');
    });
  });

  describe('computeEntryHash', () => {
    it('is SHA-256 over prevHash | table | canonical(content) without a secret', () => {
      const row = auditRow();
      const hash = computeEntryHash('auditLog', row, GENESIS_HASH);
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      expect(hash).toBe(expectedHash('auditLog', row, GENESIS_HASH));
    });

    it('is HMAC-SHA256 keyed by the secret when one is given', () => {
      const row = auditRow();
      const keyed = computeEntryHash('auditLog', row, GENESIS_HASH, SECRET);
      expect(keyed).toBe(expectedHash('auditLog', row, GENESIS_HASH, SECRET));
      expect(keyed).not.toBe(computeEntryHash('auditLog', row, GENESIS_HASH));
      expect(keyed).not.toBe(computeEntryHash('auditLog', row, GENESIS_HASH, 'b'.repeat(32)));
    });

    it('is deterministic', () => {
      expect(computeEntryHash('auditLog', auditRow(), GENESIS_HASH)).toBe(
        computeEntryHash('auditLog', auditRow(), GENESIS_HASH),
      );
    });

    it.each(AUDIT_CHAIN_TABLES.auditLog.map((f) => [f]))('changes when hashed field "%s" changes', (field) => {
      const original = auditRow();
      const value = original[field];
      const altered =
        value instanceof Date
          ? new Date(value.getTime() + 1)
          : typeof value === 'object'
            ? { ...(value as object), tampered: true }
            : `${String(value)}-tampered`;
      expect(computeEntryHash('auditLog', { ...original, [field]: altered }, GENESIS_HASH)).not.toBe(
        computeEntryHash('auditLog', original, GENESIS_HASH),
      );
    });

    it('ignores columns that are not part of the hashed content', () => {
      const row = auditRow();
      const withChainColumns = { ...row, chainSeq: 7, prevHash: 'x', hash: 'y', unrelated: 'z' };
      expect(computeEntryHash('auditLog', withChainColumns, GENESIS_HASH)).toBe(
        computeEntryHash('auditLog', row, GENESIS_HASH),
      );
    });

    it('treats a missing hashed field the same as null', () => {
      const { reason: _omit, ...withoutReason } = auditRow();
      expect(computeEntryHash('auditLog', withoutReason, GENESIS_HASH)).toBe(
        computeEntryHash('auditLog', auditRow({ reason: null }), GENESIS_HASH),
      );
    });

    it('binds the table name, so the same content hashes differently per chain', () => {
      const row = { id: 'x', changedBy: 'u', reason: 'r', createdAt: new Date(0) };
      const hashes = (Object.keys(AUDIT_CHAIN_TABLES) as AuditChainTable[]).map((t) =>
        computeEntryHash(t, row, GENESIS_HASH),
      );
      expect(new Set(hashes).size).toBe(hashes.length);
    });

    it('binds prevHash, so the same row hashes differently at another chain position', () => {
      const row = auditRow();
      expect(computeEntryHash('auditLog', row, GENESIS_HASH)).not.toBe(
        computeEntryHash('auditLog', row, 'f'.repeat(64)),
      );
    });
  });

  describe('chain linking', () => {
    /** Builds a chain the same way the seal job does. */
    function buildChain(rows: Record<string, unknown>[], secret?: string) {
      let prevHash = GENESIS_HASH;
      return rows.map((row, i) => {
        const hash = computeEntryHash('auditLog', row, prevHash, secret);
        const link = { ...row, chainSeq: i + 1, prevHash, hash };
        prevHash = hash;
        return link;
      });
    }

    /** Recomputes every link; returns the chainSeq of the first bad one, or null. */
    function firstBadLink(chain: ReturnType<typeof buildChain>, secret?: string): number | null {
      let prevHash = GENESIS_HASH;
      for (const link of chain) {
        if (link.prevHash !== prevHash) return link.chainSeq;
        if (computeEntryHash('auditLog', link, prevHash, secret) !== link.hash) return link.chainSeq;
        prevHash = link.hash;
      }
      return null;
    }

    const rows = [1, 2, 3, 4].map((n) => auditRow({ id: `log-${n}`, createdAt: new Date(Date.UTC(2026, 11, n)) }));

    it('starts at the genesis hash and links each entry to the previous hash', () => {
      const chain = buildChain(rows);
      expect(chain[0].prevHash).toBe(GENESIS_HASH);
      for (let i = 1; i < chain.length; i++) expect(chain[i].prevHash).toBe(chain[i - 1].hash);
      expect(firstBadLink(chain)).toBeNull();
    });

    it('detects an edited row at that row', () => {
      const chain = buildChain(rows);
      chain[1] = { ...chain[1], reason: 'rewritten' };
      expect(firstBadLink(chain)).toBe(2);
    });

    it('detects an edited row even if its hash is recomputed, at the next row', () => {
      const chain = buildChain(rows);
      const edited = { ...chain[1], reason: 'rewritten' };
      chain[1] = { ...edited, hash: computeEntryHash('auditLog', edited, edited.prevHash) };
      expect(firstBadLink(chain)).toBe(3);
    });

    it('detects re-ordered rows', () => {
      const chain = buildChain(rows);
      [chain[1], chain[2]] = [chain[2], chain[1]];
      expect(firstBadLink(chain)).toBe(3);
    });

    it('cannot be re-forged without the HMAC key', () => {
      const chain = buildChain(rows, SECRET);
      // An attacker with database access rebuilds the whole chain with plain SHA-256.
      const forged = buildChain([rows[0], { ...rows[1], reason: 'rewritten' }, rows[2], rows[3]]);
      expect(firstBadLink(forged, SECRET)).toBe(1);
      expect(firstBadLink(chain, SECRET)).toBeNull();
    });
  });

  describe('computeRootHash', () => {
    const heads = {
      auditLog: { chainSeq: 3, hash: 'a'.repeat(64) },
      engagementAuditLog: { chainSeq: 1, hash: 'b'.repeat(64) },
      milestoneAuditLog: { chainSeq: 0, hash: GENESIS_HASH },
    };

    it('is SHA-256 over the sorted "table:seq:hash" lines', () => {
      const expected = createHash('sha256')
        .update(
          [
            `auditLog:3:${'a'.repeat(64)}`,
            `engagementAuditLog:1:${'b'.repeat(64)}`,
            `milestoneAuditLog:0:${GENESIS_HASH}`,
          ].join('\n'),
        )
        .digest('hex');
      expect(computeRootHash(heads)).toBe(expected);
    });

    it('does not depend on key order', () => {
      const reordered = {
        milestoneAuditLog: heads.milestoneAuditLog,
        auditLog: heads.auditLog,
        engagementAuditLog: heads.engagementAuditLog,
      };
      expect(computeRootHash(reordered)).toBe(computeRootHash(heads));
    });

    it('changes when any head sequence or hash changes', () => {
      const root = computeRootHash(heads);
      expect(computeRootHash({ ...heads, auditLog: { chainSeq: 2, hash: 'a'.repeat(64) } })).not.toBe(root);
      expect(computeRootHash({ ...heads, auditLog: { chainSeq: 3, hash: 'c'.repeat(64) } })).not.toBe(root);
    });
  });
});
