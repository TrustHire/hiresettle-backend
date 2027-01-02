import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiKeyGuard } from './api-key.guard';
import { PrismaService } from '../../prisma/prisma.service';

describe('ApiKeyGuard', () => {
  let guard: ApiKeyGuard;
  let reflector: jest.Mocked<Reflector>;
  let prisma: { apiKey: { findUnique: jest.Mock; update: jest.Mock } };

  const createContext = (headers: Record<string, string | undefined>): ExecutionContext =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ headers }),
      }),
      getHandler: () => ({}),
      getClass: () => ({}),
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    reflector = { getAllAndOverride: jest.fn() } as unknown as jest.Mocked<Reflector>;
    prisma = {
      apiKey: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
    };
    guard = new ApiKeyGuard(reflector, prisma as unknown as PrismaService);
  });

  it('allows public routes without an API key', async () => {
    reflector.getAllAndOverride.mockReturnValue(true);

    await expect(guard.canActivate(createContext({}))).resolves.toBe(true);
    expect(prisma.apiKey.findUnique).not.toHaveBeenCalled();
  });

  it('rejects requests without an API key header', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);

    await expect(guard.canActivate(createContext({}))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rejects unknown API keys', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    prisma.apiKey.findUnique.mockResolvedValue(null);

    await expect(
      guard.canActivate(createContext({ 'x-api-key': 'unknown-key' })),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects revoked or expired API keys', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    prisma.apiKey.findUnique.mockResolvedValue({
      id: 'key-1',
      revokedAt: new Date(),
      expiresAt: null,
    });

    await expect(
      guard.canActivate(createContext({ 'x-api-key': 'revoked-key' })),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('allows valid API keys and attaches the key to the request', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    const apiKey = {
      id: 'key-1',
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    };
    prisma.apiKey.findUnique.mockResolvedValue(apiKey);
    prisma.apiKey.update.mockResolvedValue(apiKey);
    const request: { headers: Record<string, string>; apiKey?: unknown } = {
      headers: { 'x-api-key': 'valid-key' },
    };
    const context = {
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => ({}),
      getClass: () => ({}),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.apiKey).toEqual(apiKey);
  });
});
