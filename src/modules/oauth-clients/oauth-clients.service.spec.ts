import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { OAuthClientsService, OAuthError, CLIENT_TOKEN_TYPE } from './oauth-clients.service';
import { hashSecret, verifySecret } from '../../common/crypto/secret-box';

const PUBLIC_FIELDS = {
  id: true,
  clientId: true,
  name: true,
  scopes: true,
  revokedAt: true,
  lastUsedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

describe('OAuthClientsService', () => {
  let service: OAuthClientsService;
  let prisma: any;
  let jwt: { signAsync: jest.Mock };
  let config: { get: jest.Mock };

  const companyId = 'company-1';
  const createdById = 'user-1';
  const clientId = 'client-1';

  const publicClient = {
    id: clientId,
    clientId: 'hsc_abc',
    name: 'My App',
    scopes: ['read', 'write'],
    revokedAt: null,
    lastUsedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    prisma = {
      oAuthClient: {
        create: jest.fn(),
        findMany: jest.fn(),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
    };
    jwt = { signAsync: jest.fn().mockResolvedValue('signed.jwt.token') };
    config = { get: jest.fn().mockReturnValue(undefined) };
    service = new OAuthClientsService(prisma, jwt as unknown as JwtService, config as unknown as ConfigService);
  });

  describe('create', () => {
    it('returns the plaintext secret once and stores only its hash', async () => {
      prisma.oAuthClient.create.mockResolvedValue(publicClient);

      const result = await service.create(companyId, createdById, { name: '  My App  ', scopes: ['read', 'write'] } as any);

      expect(result.clientSecret).toMatch(/^hss_/);
      expect(result).toMatchObject(publicClient);

      const createArgs = prisma.oAuthClient.create.mock.calls[0][0];
      expect(createArgs.select).toEqual(PUBLIC_FIELDS);
      expect(createArgs.data.name).toBe('My App');
      expect(createArgs.data.companyId).toBe(companyId);
      expect(createArgs.data.createdById).toBe(createdById);
      expect(createArgs.data.secretHash).toBeDefined();
      expect(createArgs.data.secretHash).not.toBe(result.clientSecret);
      await expect(verifySecret(result.clientSecret, createArgs.data.secretHash)).resolves.toBe(true);
    });
  });

  describe('update', () => {
    it('updates name and scopes for an active client', async () => {
      prisma.oAuthClient.findFirst.mockResolvedValue(publicClient);
      prisma.oAuthClient.update.mockResolvedValue({ ...publicClient, name: 'Renamed' });

      const result = await service.update(companyId, clientId, { name: ' Renamed ', scopes: ['read'] } as any);

      expect(result.name).toBe('Renamed');
      expect(prisma.oAuthClient.update).toHaveBeenCalledWith({
        where: { id: clientId },
        data: { name: 'Renamed', scopes: ['read'] },
        select: PUBLIC_FIELDS,
      });
    });

    it('rejects updates to a revoked client', async () => {
      prisma.oAuthClient.findFirst.mockResolvedValue({ ...publicClient, revokedAt: new Date() });

      await expect(service.update(companyId, clientId, { name: 'X' } as any)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.oAuthClient.update).not.toHaveBeenCalled();
    });

    it('throws NotFound when the client does not exist', async () => {
      prisma.oAuthClient.findFirst.mockResolvedValue(null);

      await expect(service.update(companyId, clientId, { name: 'X' } as any)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('rotateSecret', () => {
    it('returns a new plaintext secret and stores its hash', async () => {
      prisma.oAuthClient.findFirst.mockResolvedValue(publicClient);
      prisma.oAuthClient.update.mockResolvedValue(publicClient);

      const result = await service.rotateSecret(companyId, clientId);

      expect(result.clientSecret).toMatch(/^hss_/);
      const updateArgs = prisma.oAuthClient.update.mock.calls[0][0];
      expect(updateArgs.select).toEqual(PUBLIC_FIELDS);
      expect(updateArgs.data.secretHash).not.toBe(result.clientSecret);
      await expect(verifySecret(result.clientSecret, updateArgs.data.secretHash)).resolves.toBe(true);
    });

    it('rejects rotation for a revoked client', async () => {
      prisma.oAuthClient.findFirst.mockResolvedValue({ ...publicClient, revokedAt: new Date() });

      await expect(service.rotateSecret(companyId, clientId)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.oAuthClient.update).not.toHaveBeenCalled();
    });
  });

  describe('revoke', () => {
    it('sets revokedAt on the client', async () => {
      prisma.oAuthClient.findFirst.mockResolvedValue(publicClient);
      prisma.oAuthClient.update.mockResolvedValue({ ...publicClient, revokedAt: new Date() });

      const result = await service.revoke(companyId, clientId);

      expect(result.revokedAt).toBeInstanceOf(Date);
      const updateArgs = prisma.oAuthClient.update.mock.calls[0][0];
      expect(updateArgs.where).toEqual({ id: clientId });
      expect(updateArgs.data.revokedAt).toBeInstanceOf(Date);
      expect(updateArgs.select).toEqual(PUBLIC_FIELDS);
    });

    it('throws NotFound when the client does not exist', async () => {
      prisma.oAuthClient.findFirst.mockResolvedValue(null);

      await expect(service.revoke(companyId, clientId)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('issueToken', () => {
    const secret = 'hss_valid_secret';
    let secretHash: string;

    beforeEach(async () => {
      secretHash = await hashSecret(secret);
    });

    const storedClient = (overrides: any = {}) => ({
      id: clientId,
      clientId: 'hsc_abc',
      companyId,
      scopes: ['read', 'write'],
      secretHash,
      revokedAt: null,
      company: { stellarAddress: 'GABC', role: 'owner', deactivatedAt: null, deletedAt: null },
      ...overrides,
    });

    it('issues a token for a valid secret', async () => {
      prisma.oAuthClient.findUnique.mockResolvedValue(storedClient());
      prisma.oAuthClient.update.mockResolvedValue({});

      const result = await service.issueToken('hsc_abc', secret);

      expect(result).toEqual({
        access_token: 'signed.jwt.token',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'read write',
      });
      expect(jwt.signAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          sub: companyId,
          cid: clientId,
          clientId: 'hsc_abc',
          role: 'owner',
          stellarAddress: 'GABC',
          scope: 'read write',
          type: CLIENT_TOKEN_TYPE,
        }),
        { expiresIn: 3600 },
      );
      expect(prisma.oAuthClient.update).toHaveBeenCalledWith({
        where: { id: clientId },
        data: { lastUsedAt: expect.any(Date) },
      });
    });

    it('rejects a wrong secret', async () => {
      prisma.oAuthClient.findUnique.mockResolvedValue(storedClient());

      await expect(service.issueToken('hsc_abc', 'wrong')).rejects.toMatchObject({ error: 'invalid_client', status: 401 });
      expect(jwt.signAsync).not.toHaveBeenCalled();
    });

    it('rejects a revoked client', async () => {
      prisma.oAuthClient.findUnique.mockResolvedValue(storedClient({ revokedAt: new Date() }));

      await expect(service.issueToken('hsc_abc', secret)).rejects.toBeInstanceOf(OAuthError);
      expect(jwt.signAsync).not.toHaveBeenCalled();
    });

    it('rejects requested scopes outside the allowed set', async () => {
      prisma.oAuthClient.findUnique.mockResolvedValue(storedClient());

      await expect(service.issueToken('hsc_abc', secret, 'read admin')).rejects.toMatchObject({
        error: 'invalid_scope',
        status: 400,
      });
      expect(jwt.signAsync).not.toHaveBeenCalled();
    });

    it('narrows scopes when requested scopes are a subset', async () => {
      prisma.oAuthClient.findUnique.mockResolvedValue(storedClient());
      prisma.oAuthClient.update.mockResolvedValue({});

      const result = await service.issueToken('hsc_abc', secret, 'read');

      expect(result.scope).toBe('read');
    });

    it('rejects missing credentials', async () => {
      await expect(service.issueToken(undefined, undefined)).rejects.toMatchObject({ error: 'invalid_client', status: 401 });
    });
  });
});
