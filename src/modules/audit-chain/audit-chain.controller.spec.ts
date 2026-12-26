import { BadRequestException, RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { UserRole } from '@prisma/client';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { AuditChainController } from './audit-chain.controller';
import { AuditChainService, VerificationReport } from './audit-chain.service';

const report: VerificationReport = {
  valid: true,
  checkedAt: new Date('2026-12-22T02:00:00Z'),
  chains: [],
  firstBrokenLink: null,
  latestAnchor: null,
};

describe('AuditChainController', () => {
  let controller: AuditChainController;
  let service: jest.Mocked<Pick<AuditChainService, 'verify' | 'getLastReport' | 'sealAll'>>;

  beforeEach(() => {
    service = {
      verify: jest.fn().mockResolvedValue(report),
      getLastReport: jest.fn().mockReturnValue(null),
      sealAll: jest.fn().mockResolvedValue({ auditLog: 2, engagementAuditLog: 0, milestoneAuditLog: 1 }),
    };
    controller = new AuditChainController(service as unknown as AuditChainService);
  });

  describe('access control', () => {
    it('is mounted at admin/audit-chain', () => {
      expect(Reflect.getMetadata(PATH_METADATA, AuditChainController)).toBe('admin/audit-chain');
    });

    it('requires a JWT and the ADMIN role on every route', () => {
      expect(Reflect.getMetadata(GUARDS_METADATA, AuditChainController)).toEqual([JwtAuthGuard, RolesGuard]);
      expect(Reflect.getMetadata(ROLES_KEY, AuditChainController)).toEqual([UserRole.ADMIN]);
    });

    it.each([
      ['verify', RequestMethod.GET, 'verify'],
      ['lastReport', RequestMethod.GET, 'last-report'],
      ['seal', RequestMethod.POST, 'seal'],
    ] as const)('%s is %s /%s', (handler, method, path) => {
      const fn = AuditChainController.prototype[handler];
      expect(Reflect.getMetadata(METHOD_METADATA, fn)).toBe(method);
      expect(Reflect.getMetadata(PATH_METADATA, fn)).toBe(path);
    });
  });

  describe('GET verify', () => {
    it('verifies every chain when no table is given', async () => {
      await expect(controller.verify()).resolves.toBe(report);
      expect(service.verify).toHaveBeenCalledWith(undefined);
    });

    it.each(['auditLog', 'engagementAuditLog', 'milestoneAuditLog'])('verifies only %s when asked', async (table) => {
      await controller.verify(table);
      expect(service.verify).toHaveBeenCalledWith([table]);
    });

    it('rejects an unknown table without touching the service', () => {
      expect(() => controller.verify('users')).toThrow(BadRequestException);
      expect(() => controller.verify('users')).toThrow(
        'table must be one of: auditLog, engagementAuditLog, milestoneAuditLog',
      );
      expect(service.verify).not.toHaveBeenCalled();
    });

    it('does not accept inherited object keys as table names', () => {
      expect(() => controller.verify('toString')).toThrow(BadRequestException);
    });
  });

  describe('GET last-report', () => {
    it('returns the most recent report', () => {
      service.getLastReport.mockReturnValue(report);
      expect(controller.lastReport()).toBe(report);
    });

    it('explains when nothing has run since the last restart', () => {
      expect(controller.lastReport()).toEqual({ message: 'No verification has run since the last restart' });
    });
  });

  describe('POST seal', () => {
    it('seals pending entries and returns the per-table counts', async () => {
      await expect(controller.seal()).resolves.toEqual({ auditLog: 2, engagementAuditLog: 0, milestoneAuditLog: 1 });
      expect(service.sealAll).toHaveBeenCalledTimes(1);
    });
  });
});
