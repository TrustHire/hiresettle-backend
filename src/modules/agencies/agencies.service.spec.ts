import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AgenciesService } from './agencies.service';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailService } from '../email/email.service';

describe('AgenciesService', () => {
  let service: AgenciesService;
  let prisma: any;
  let emailService: any;

  beforeEach(async () => {
    prisma = {
      agency: {
        create: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(),
      },
      agencyMember: {
        create: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        delete: jest.fn(),
        update: jest.fn(),
      },
      agencyInvite: {
        create: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      engagement: {
        findMany: jest.fn(),
      },
      payout: {
        findMany: jest.fn(),
      },
      $transaction: jest.fn((cb: any) => cb(prisma)),
    };

    emailService = {
      sendAgencyInviteEmail: jest.fn().mockResolvedValue(undefined),
      sendEmail: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AgenciesService,
        { provide: PrismaService, useValue: prisma },
        { provide: EmailService, useValue: emailService },
      ],
    }).compile();

    service = module.get<AgenciesService>(AgenciesService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('createAgency', () => {
    it('creates an agency and makes the creator OWNER', async () => {
      const dto = { name: 'Acme Agency' } as any;
      prisma.agency.create.mockResolvedValue({ id: 'agency-1', name: 'Acme Agency' });
      prisma.agencyMember.create.mockResolvedValue({ id: 'member-1', role: 'OWNER' });

      const result = await service.createAgency('user-1', dto);

      expect(prisma.agency.create).toHaveBeenCalled();
      expect(prisma.agencyMember.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ userId: 'user-1', role: 'OWNER' }),
        }),
      );
      expect(result).toBeDefined();
    });
  });

  describe('inviteMember', () => {
    it('allows the OWNER to invite a member and sends an email', async () => {
      prisma.agencyMember.findUnique.mockResolvedValue({ role: 'OWNER' });
      prisma.agencyInvite.create.mockResolvedValue({ id: 'invite-1', token: 'tok-1' });

      await service.inviteMember('owner-1', 'agency-1', { email: 'new@b.com' } as any);

      expect(prisma.agencyInvite.create).toHaveBeenCalled();
      expect(emailService.sendAgencyInviteEmail).toHaveBeenCalled();
    });

    it('rejects non-owner members', async () => {
      prisma.agencyMember.findUnique.mockResolvedValue({ role: 'MEMBER' });

      await expect(
        service.inviteMember('member-1', 'agency-1', { email: 'new@b.com' } as any),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('acceptInvite', () => {
    it('accepts a valid invite', async () => {
      prisma.agencyInvite.findUnique.mockResolvedValue({
        id: 'invite-1',
        agencyId: 'agency-1',
        email: 'new@b.com',
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 1000 * 60 * 60),
      });
      prisma.agencyMember.create.mockResolvedValue({ id: 'member-1' });
      prisma.agencyInvite.update.mockResolvedValue({ id: 'invite-1', status: 'ACCEPTED' });

      const result = await service.acceptInvite('user-1', 'tok-1');

      expect(prisma.agencyMember.create).toHaveBeenCalled();
      expect(result).toBeDefined();
    });

    it('rejects an expired invite', async () => {
      prisma.agencyInvite.findUnique.mockResolvedValue({
        id: 'invite-1',
        agencyId: 'agency-1',
        email: 'new@b.com',
        status: 'PENDING',
        expiresAt: new Date(Date.now() - 1000 * 60 * 60),
      });

      await expect(service.acceptInvite('user-1', 'tok-1')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('rejects an already used invite', async () => {
      prisma.agencyInvite.findUnique.mockResolvedValue({
        id: 'invite-1',
        agencyId: 'agency-1',
        email: 'new@b.com',
        status: 'ACCEPTED',
        expiresAt: new Date(Date.now() + 1000 * 60 * 60),
      });

      await expect(service.acceptInvite('user-1', 'tok-1')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('removeMember', () => {
    it('allows the OWNER to remove a member', async () => {
      prisma.agencyMember.findUnique.mockResolvedValue({ role: 'OWNER' });
      prisma.agencyMember.delete.mockResolvedValue({ id: 'member-2' });

      await service.removeMember('owner-1', 'agency-1', 'user-2');

      expect(prisma.agencyMember.delete).toHaveBeenCalled();
    });

    it('rejects non-owner members', async () => {
      prisma.agencyMember.findUnique.mockResolvedValue({ role: 'MEMBER' });

      await expect(
        service.removeMember('member-1', 'agency-1', 'user-2'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('getDashboard', () => {
    it('returns aggregated dashboard data for a member', async () => {
      prisma.agencyMember.findUnique.mockResolvedValue({ role: 'MEMBER' });
      prisma.agencyMember.findMany.mockResolvedValue([{ userId: 'user-1' }]);
      prisma.engagement.findMany.mockResolvedValue([]);
      prisma.payout.findMany.mockResolvedValue([]);

      const result = await service.getDashboard('user-1', 'agency-1');

      expect(result).toBeDefined();
    });

    it('throws when the user is not a member', async () => {
      prisma.agencyMember.findUnique.mockResolvedValue(null);

      await expect(service.getDashboard('user-1', 'agency-1')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });
  });
});
