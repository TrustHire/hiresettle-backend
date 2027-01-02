import { OAuthClientsController } from './oauth-clients.controller';
import { OAuthClientsService } from './oauth-clients.service';

describe('OAuthClientsController', () => {
  let controller: OAuthClientsController;
  let service: any;

  const companyId = 'company-1';
  const userId = 'user-1';
  const clientId = 'client-1';

  beforeEach(() => {
    service = {
      create: jest.fn(),
      list: jest.fn(),
      get: jest.fn(),
      update: jest.fn(),
      rotateSecret: jest.fn(),
      revoke: jest.fn(),
    };
    controller = new OAuthClientsController(service as unknown as OAuthClientsService);
  });

  it('delegates create to the service', async () => {
    const dto = { name: 'App', scopes: ['read'] } as any;
    service.create.mockResolvedValue({ id: clientId, clientSecret: 'hss_x' });

    const result = await controller.create(companyId, userId, dto);

    expect(service.create).toHaveBeenCalledWith(companyId, userId, dto);
    expect(result).toEqual({ id: clientId, clientSecret: 'hss_x' });
  });

  it('delegates list to the service', async () => {
    service.list.mockResolvedValue([]);

    await controller.list(companyId);

    expect(service.list).toHaveBeenCalledWith(companyId);
  });

  it('delegates get to the service', async () => {
    service.get.mockResolvedValue({ id: clientId });

    await controller.get(companyId, clientId);

    expect(service.get).toHaveBeenCalledWith(companyId, clientId);
  });

  it('delegates update to the service', async () => {
    const dto = { name: 'Renamed' } as any;
    service.update.mockResolvedValue({ id: clientId });

    await controller.update(companyId, clientId, dto);

    expect(service.update).toHaveBeenCalledWith(companyId, clientId, dto);
  });

  it('delegates rotateSecret to the service', async () => {
    service.rotateSecret.mockResolvedValue({ id: clientId, clientSecret: 'hss_y' });

    await controller.rotateSecret(companyId, clientId);

    expect(service.rotateSecret).toHaveBeenCalledWith(companyId, clientId);
  });

  it('delegates revoke to the service', async () => {
    service.revoke.mockResolvedValue({ id: clientId, revokedAt: new Date() });

    await controller.revoke(companyId, clientId);

    expect(service.revoke).toHaveBeenCalledWith(companyId, clientId);
  });
});
