import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiKeyScopesGuard } from './api-key-scopes.guard';

describe('ApiKeyScopesGuard', () => {
  let guard: ApiKeyScopesGuard;
  let reflector: { getAllAndOverride: jest.Mock };

  const createContext = (request: Record<string, any>): ExecutionContext =>
    ({
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => ({}),
      getClass: () => ({}),
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    reflector = { getAllAndOverride: jest.fn() };
    guard = new ApiKeyScopesGuard(reflector as unknown as Reflector);
  });

  it('allows requests when no scopes are required', () => {
    reflector.getAllAndOverride.mockReturnValue(undefined);
    const context = createContext({ apiKey: { scopes: [] } });

    expect(guard.canActivate(context)).toBe(true);
  });

  it('allows requests when required scopes are empty', () => {
    reflector.getAllAndOverride.mockReturnValue([]);
    const context = createContext({ apiKey: { scopes: ['read'] } });

    expect(guard.canActivate(context)).toBe(true);
  });

  it('throws UnauthorizedException when apiKey is missing', () => {
    reflector.getAllAndOverride.mockReturnValue(['read']);
    const context = createContext({});

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('allows requests when apiKey has all required scopes', () => {
    reflector.getAllAndOverride.mockReturnValue(['read', 'write']);
    const context = createContext({ apiKey: { scopes: ['read', 'write', 'admin'] } });

    expect(guard.canActivate(context)).toBe(true);
  });

  it('throws ForbiddenException when apiKey is missing a required scope', () => {
    reflector.getAllAndOverride.mockReturnValue(['read', 'write']);
    const context = createContext({ apiKey: { scopes: ['read'] } });

    expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
  });

  it('throws ForbiddenException when apiKey has no scopes', () => {
    reflector.getAllAndOverride.mockReturnValue(['read']);
    const context = createContext({ apiKey: { scopes: [] } });

    expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
  });

  it('throws ForbiddenException when apiKey scopes are undefined', () => {
    reflector.getAllAndOverride.mockReturnValue(['read']);
    const context = createContext({ apiKey: {} });

    expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
  });
});
