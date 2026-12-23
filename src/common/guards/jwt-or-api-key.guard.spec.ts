import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtOrApiKeyGuard } from './jwt-or-api-key.guard';
import { ApiKeyGuard } from './api-key.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

describe('JwtOrApiKeyGuard', () => {
  let guard: JwtOrApiKeyGuard;
  let reflector: Reflector;
  let apiKeyGuard: { canActivate: jest.Mock };
  let jwtGuard: { canActivate: jest.Mock };

  const createContext = (headers: Record<string, string> = {}): ExecutionContext =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ headers }),
      }),
      getHandler: () => ({}),
      getClass: () => ({}),
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    reflector = new Reflector();
    apiKeyGuard = { canActivate: jest.fn() };
    jwtGuard = { canActivate: jest.fn() };

    guard = new JwtOrApiKeyGuard(
      reflector,
      apiKeyGuard as unknown as ApiKeyGuard,
      jwtGuard as unknown as JwtAuthGuard,
    );
  });

  it('delegates to ApiKeyGuard when an API key header is present', async () => {
    apiKeyGuard.canActivate.mockResolvedValue(true);
    const ctx = createContext({ 'x-api-key': 'sk_test_123' });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(apiKeyGuard.canActivate).toHaveBeenCalledWith(ctx);
    expect(jwtGuard.canActivate).not.toHaveBeenCalled();
  });

  it('delegates to JwtAuthGuard when no API key header is present', async () => {
    jwtGuard.canActivate.mockResolvedValue(true);
    const ctx = createContext({ authorization: 'Bearer token' });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(jwtGuard.canActivate).toHaveBeenCalledWith(ctx);
    expect(apiKeyGuard.canActivate).not.toHaveBeenCalled();
  });

  it('propagates UnauthorizedException from ApiKeyGuard', async () => {
    apiKeyGuard.canActivate.mockRejectedValue(new UnauthorizedException('Invalid API key'));
    const ctx = createContext({ 'x-api-key': 'bad-key' });

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('propagates UnauthorizedException from JwtAuthGuard', async () => {
    jwtGuard.canActivate.mockRejectedValue(new UnauthorizedException('Invalid token'));
    const ctx = createContext({});

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
