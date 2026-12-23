import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CompanyRoleGuard } from './company-role.guard';
import { PrismaService } from '../../prisma/prisma.service';

describe('CompanyRoleGuard', () => {
  let guard: CompanyRoleGuard;
  let reflector: jest.Mocked<Reflector>;
  let prisma: { companyMember: { findFirst: jest.Mock } };

  const createContext = (user: any, params: any = {}): ExecutionContext =>
    ({
      getHandler: jest.fn(),
      getClass: jest.fn(),
      switchToHttp: () => ({
        getRequest: () => ({ user, params }),
      }),
    } as unknown as ExecutionContext);

  beforeEach(() => {
    reflector = {
      getAllAndOverride: jest.fn(),
    } as unknown as jest.Mocked<Reflector>;
    prisma = {
      companyMember: {
        findFirst: jest.fn(),
      },
    };
    guard = new CompanyRoleGuard(reflector, prisma as unknown as PrismaService);
  });

  it('allows access when no roles are required', async () => {
    reflector.getAllAndOverride.mockReturnValue(undefined);

    await expect(guard.canActivate(createContext({ id: 'user-1' }))).resolves.toBe(true);
    expect(prisma.companyMember.findFirst).not.toHaveBeenCalled();
  });

  it('allows access when the user has a required role', async () => {
    reflector.getAllAndOverride.mockReturnValue(['ADMIN', 'OWNER']);
    prisma.companyMember.findFirst.mockResolvedValue({ id: 'member-1', role: 'ADMIN' });

    await expect(
      guard.canActivate(createContext({ id: 'user-1' }, { companyId: 'company-1' })),
    ).resolves.toBe(true);
    expect(prisma.companyMember.findFirst).toHaveBeenCalledWith({
      where: {
        companyId: 'company-1',
        userId: 'user-1',
        role: { in: ['ADMIN', 'OWNER'] },
      },
    });
  });

  it('throws ForbiddenException when the user lacks the required role', async () => {
    reflector.getAllAndOverride.mockReturnValue(['ADMIN']);
    prisma.companyMember.findFirst.mockResolvedValue(null);

    await expect(
      guard.canActivate(createContext({ id: 'user-1' }, { companyId: 'company-1' })),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('throws ForbiddenException when the user is missing', async () => {
    reflector.getAllAndOverride.mockReturnValue(['ADMIN']);

    await expect(
      guard.canActivate(createContext(undefined, { companyId: 'company-1' })),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.companyMember.findFirst).not.toHaveBeenCalled();
  });

  it('throws ForbiddenException when companyId is missing', async () => {
    reflector.getAllAndOverride.mockReturnValue(['ADMIN']);

    await expect(guard.canActivate(createContext({ id: 'user-1' }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.companyMember.findFirst).not.toHaveBeenCalled();
  });
});
