import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AtsProvider, Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { PrismaService } from '../../common/prisma/prisma.service';
import { decryptSecret, encryptSecret } from '../../common/crypto/secret-box';
import { NotificationsService } from '../notifications/notifications.service';
import { AtsService } from './ats.service';
import { normalizeAtsEvent, verifyAtsSignature } from './ats-providers';

jest.mock('./ats-providers', () => ({
  normalizeAtsEvent: jest.fn(),
  verifyAtsSignature: jest.fn(),
}));

jest.mock('../../common/crypto/secret-box', () => ({
  encryptSecret: jest.fn((s: string) => `enc:${s}`),
  decryptSecret: jest.fn((s: string) => s.replace(/^enc:/, '')),
}));

const mockedVerify = verifyAtsSignature as jest.Mock;
const mockedNormalize = normalizeAtsEvent as jest.Mock;

function p2002() {
  return new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' });
}

describe('AtsService', () => {
  let prisma: any;
  let notifications: any;
  let service: AtsService;

  beforeEach(() => {
    jest.clearAllMocks();
    prisma = {
      atsIntegration: {
        create: jest.fn(),
        findMany: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      atsEngagementMapping: {
        create: jest.fn(),
        findMany: jest.fn(),
        deleteMany: jest.fn(),
      },
      atsWebhookEvent: {
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
        findMany: jest.fn(),
      },
      engagement: { findUnique: jest.fn() },
    };
    notifications = { create: jest.fn() };
    service = new AtsService(prisma as PrismaService, notifications as NotificationsService, new ConfigService());
  });

  const integrationRow = (over: Partial<any> = {}) => ({
    id: 'int-1',
    companyId: 'co-1',
    provider: AtsProvider.GREENHOUSE,
    secretEnc: 'enc:secret',
    disabledAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  });

  describe('createIntegration', () => {
    it('creates an integration and returns the plaintext secret', async () => {
      prisma.atsIntegration.create.mockResolvedValue(integrationRow());
      const res = await service.createIntegration('co-1', { provider: AtsProvider.GREENHOUSE, secret: 's3cr3t' } as any);
      expect(prisma.atsIntegration.create).toHaveBeenCalledWith({
        data: { companyId: 'co-1', provider: AtsProvider.GREENHOUSE, secretEnc: 'enc:s3cr3t' },
      });
      expect(res.secret).toBe('s3cr3t');
      expect((res as any).secretEnc).toBeUndefined();
    });

    it('maps P2002 to ConflictException', async () => {
      prisma.atsIntegration.create.mockRejectedValue(p2002());
      await expect(
        service.createIntegration('co-1', { provider: AtsProvider.GREENHOUSE, secret: 'x' } as any),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('rotateSecret', () => {
    it('rotates the secret for an owned integration', async () => {
      prisma.atsIntegration.findUnique.mockResolvedValue(integrationRow());
      prisma.atsIntegration.update.mockResolvedValue(integrationRow({ secretEnc: 'enc:new' }));
      const res = await service.rotateSecret('co-1', 'int-1', 'new');
      expect(prisma.atsIntegration.update).toHaveBeenCalledWith({
        where: { id: 'int-1' },
        data: { secretEnc: 'enc:new' },
      });
      expect(res.secret).toBe('new');
    });

    it('throws NotFound for an integration owned by another company', async () => {
      prisma.atsIntegration.findUnique.mockResolvedValue(integrationRow({ companyId: 'other' }));
      await expect(service.rotateSecret('co-1', 'int-1')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('setEnabled', () => {
    it('clears disabledAt when enabling', async () => {
      prisma.atsIntegration.findUnique.mockResolvedValue(integrationRow({ disabledAt: new Date() }));
      prisma.atsIntegration.update.mockResolvedValue(integrationRow({ disabledAt: null }));
      await service.setEnabled('co-1', 'int-1', true);
      expect(prisma.atsIntegration.update).toHaveBeenCalledWith({
        where: { id: 'int-1' },
        data: { disabledAt: null },
      });
    });

    it('sets disabledAt when disabling', async () => {
      prisma.atsIntegration.findUnique.mockResolvedValue(integrationRow());
      prisma.atsIntegration.update.mockResolvedValue(integrationRow({ disabledAt: new Date() }));
      await service.setEnabled('co-1', 'int-1', false);
      expect(prisma.atsIntegration.update.mock.calls[0][0].data.disabledAt).toBeInstanceOf(Date);
    });
  });

  describe('mapping CRUD', () => {
    it('creates a mapping for an owned engagement', async () => {
      prisma.atsIntegration.findUnique.mockResolvedValue(integrationRow());
      prisma.engagement.findUnique.mockResolvedValue({ id: 'eng-1', companyId: 'co-1', companyAddress: 'addr' });
      prisma.atsEngagementMapping.create.mockResolvedValue({ id: 'map-1' });
      const res = await service.createMapping({ id: 'co-1' }, 'int-1', {
        engagementId: 'eng-1',
        externalJobId: 'job-1',
      } as any);
      expect(res).toEqual({ id: 'map-1' });
    });

    it('rejects when neither job nor candidate id is provided', async () => {
      prisma.atsIntegration.findUnique.mockResolvedValue(integrationRow());
      await expect(
        service.createMapping({ id: 'co-1' }, 'int-1', { engagementId: 'eng-1' } as any),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects an engagement owned by another company', async () => {
      prisma.atsIntegration.findUnique.mockResolvedValue(integrationRow());
      prisma.engagement.findUnique.mockResolvedValue({ id: 'eng-1', companyId: 'other', companyAddress: 'addr' });
      await expect(
        service.createMapping({ id: 'co-1' }, 'int-1', { engagementId: 'eng-1', externalJobId: 'j' } as any),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('lists mappings', async () => {
      prisma.atsIntegration.findUnique.mockResolvedValue(integrationRow());
      prisma.atsEngagementMapping.findMany.mockResolvedValue([{ id: 'map-1' }]);
      await expect(service.listMappings('co-1', 'int-1')).resolves.toEqual([{ id: 'map-1' }]);
    });

    it('deletes a mapping and throws when missing', async () => {
      prisma.atsIntegration.findUnique.mockResolvedValue(integrationRow());
      prisma.atsEngagementMapping.deleteMany.mockResolvedValue({ count: 1 });
      await expect(service.deleteMapping('co-1', 'int-1', 'map-1')).resolves.toEqual({ deleted: true, id: 'map-1' });
      prisma.atsEngagementMapping.deleteMany.mockResolvedValue({ count: 0 });
      await expect(service.deleteMapping('co-1', 'int-1', 'map-1')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('handleWebhook', () => {
    const rawBody = Buffer.from('{"action":"hire"}');
    const body = { action: 'hire' };

    it('rejects unknown integrations', async () => {
      prisma.atsIntegration.findUnique.mockResolvedValue(null);
      await expect(service.handleWebhook('int-1', rawBody, {}, body)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('rejects disabled integrations', async () => {
      prisma.atsIntegration.findUnique.mockResolvedValue(integrationRow({ disabledAt: new Date() }));
      await expect(service.handleWebhook('int-1', rawBody, {}, body)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('rejects invalid signatures', async () => {
      prisma.atsIntegration.findUnique.mockResolvedValue(integrationRow());
      mockedVerify.mockReturnValue(false);
      await expect(service.handleWebhook('int-1', rawBody, {}, body)).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('returns duplicate on repeated payloads', async () => {
      prisma.atsIntegration.findUnique.mockResolvedValue(integrationRow());
      mockedVerify.mockReturnValue(true);
      mockedNormalize.mockReturnValue({ eventType: 'hire', isHire: true, externalJobId: 'j', externalCandidateId: 'c' });
      prisma.atsWebhookEvent.create.mockRejectedValue(p2002());
      await expect(service.handleWebhook('int-1', rawBody, {}, body)).resolves.toEqual({
        received: true,
        outcome: 'duplicate',
      });
    });

    it('ignores non-hire events', async () => {
      prisma.atsIntegration.findUnique.mockResolvedValue(integrationRow());
      mockedVerify.mockReturnValue(true);
      mockedNormalize.mockReturnValue({ eventType: 'stage_change', isHire: false });
      prisma.atsWebhookEvent.create.mockResolvedValue({ id: 'evt-1' });
      prisma.atsWebhookEvent.update.mockResolvedValue({});
      await expect(service.handleWebhook('int-1', rawBody, {}, body)).resolves.toEqual({
        received: true,
        outcome: 'ignored',
      });
      expect(prisma.atsWebhookEvent.create).toHaveBeenCalledWith({
        data: {
          integrationId: 'int-1',
          payloadHash: createHash('sha256').update(rawBody).digest('hex'),
          eventType: 'stage_change',
          outcome: 'processing',
        },
      });
    });
  });
});
