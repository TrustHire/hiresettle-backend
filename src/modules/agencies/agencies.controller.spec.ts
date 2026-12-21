import { Test, TestingModule } from '@nestjs/testing';
import { AgenciesController } from './agencies.controller';
import { AgenciesService } from './agencies.service';

describe('AgenciesController', () => {
  let controller: AgenciesController;
  let service: jest.Mocked<AgenciesService>;

  const mockService = {
    createAgency: jest.fn(),
    acceptInvite: jest.fn(),
    inviteMember: jest.fn(),
    listMembers: jest.fn(),
    removeMember: jest.fn(),
    getDashboard: jest.fn(),
    getMemberEngagements: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AgenciesController],
      providers: [{ provide: AgenciesService, useValue: mockService }],
    }).compile();

    controller = module.get<AgenciesController>(AgenciesController);
    service = module.get(AgenciesService);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('create delegates to createAgency', async () => {
    const dto = { name: 'Acme Agency' } as any;
    mockService.createAgency.mockResolvedValue({ id: 'agency-1' } as any);
    await expect(controller.create('user-1', dto)).resolves.toEqual({ id: 'agency-1' });
    expect(service.createAgency).toHaveBeenCalledWith('user-1', dto);
  });

  it('acceptInvite delegates to acceptInvite', async () => {
    mockService.acceptInvite.mockResolvedValue({ id: 'member-1' } as any);
    await expect(controller.acceptInvite('user-1', 'token-1')).resolves.toEqual({ id: 'member-1' });
    expect(service.acceptInvite).toHaveBeenCalledWith('user-1', 'token-1');
  });

  it('inviteMember delegates to inviteMember', async () => {
    const dto = { email: 'a@b.com' } as any;
    mockService.inviteMember.mockResolvedValue({ id: 'invite-1' } as any);
    await expect(controller.inviteMember('user-1', 'agency-1', dto)).resolves.toEqual({ id: 'invite-1' });
    expect(service.inviteMember).toHaveBeenCalledWith('user-1', 'agency-1', dto);
  });

  it('listMembers delegates to listMembers', async () => {
    mockService.listMembers.mockResolvedValue([] as any);
    await expect(controller.listMembers('user-1', 'agency-1')).resolves.toEqual([]);
    expect(service.listMembers).toHaveBeenCalledWith('user-1', 'agency-1');
  });

  it('removeMember delegates to removeMember', async () => {
    mockService.removeMember.mockResolvedValue({ success: true } as any);
    await expect(controller.removeMember('owner-1', 'agency-1', 'user-2')).resolves.toEqual({ success: true });
    expect(service.removeMember).toHaveBeenCalledWith('owner-1', 'agency-1', 'user-2');
  });

  it('getDashboard delegates to getDashboard', async () => {
    mockService.getDashboard.mockResolvedValue({ members: [] } as any);
    await expect(controller.getDashboard('user-1', 'agency-1')).resolves.toEqual({ members: [] });
    expect(service.getDashboard).toHaveBeenCalledWith('user-1', 'agency-1');
  });

  it('getMemberEngagements delegates to getMemberEngagements', async () => {
    mockService.getMemberEngagements.mockResolvedValue([] as any);
    await expect(controller.getMemberEngagements('owner-1', 'agency-1')).resolves.toEqual([]);
    expect(service.getMemberEngagements).toHaveBeenCalledWith('owner-1', 'agency-1');
  });
});
