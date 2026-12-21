import { AtsController } from './ats.controller';
import { AtsService } from './ats.service';

describe('AtsController', () => {
  let service: any;
  let controller: AtsController;

  beforeEach(() => {
    service = {
      createIntegration: jest.fn(),
      listIntegrations: jest.fn(),
      rotateSecret: jest.fn(),
      setEnabled: jest.fn(),
      deleteIntegration: jest.fn(),
      listEvents: jest.fn(),
      createMapping: jest.fn(),
      listMappings: jest.fn(),
      deleteMapping: jest.fn(),
      handleWebhook: jest.fn(),
    };
    controller = new AtsController(service as AtsService);
  });

  it('delegates integration endpoints to the service', async () => {
    const dto = { provider: 'GREENHOUSE', secret: 's' } as any;
    await controller.createIntegration({ id: 'co-1' } as any, dto);
    expect(service.createIntegration).toHaveBeenCalledWith('co-1', dto);

    await controller.listIntegrations({ id: 'co-1' } as any);
    expect(service.listIntegrations).toHaveBeenCalledWith('co-1');

    await controller.rotateSecret({ id: 'co-1' } as any, 'int-1', { secret: 'n' } as any);
    expect(service.rotateSecret).toHaveBeenCalledWith('co-1', 'int-1', 'n');

    await controller.setEnabled({ id: 'co-1' } as any, 'int-1', { enabled: false } as any);
    expect(service.setEnabled).toHaveBeenCalledWith('co-1', 'int-1', false);

    await controller.deleteIntegration({ id: 'co-1' } as any, 'int-1');
    expect(service.deleteIntegration).toHaveBeenCalledWith('co-1', 'int-1');

    await controller.listEvents({ id: 'co-1' } as any, 'int-1', 10);
    expect(service.listEvents).toHaveBeenCalledWith('co-1', 'int-1', 10);
  });

  it('delegates mapping endpoints to the service', async () => {
    const dto = { engagementId: 'eng-1', externalJobId: 'j' } as any;
    await controller.createMapping({ id: 'co-1' } as any, 'int-1', dto);
    expect(service.createMapping).toHaveBeenCalledWith({ id: 'co-1' }, 'int-1', dto);

    await controller.listMappings({ id: 'co-1' } as any, 'int-1');
    expect(service.listMappings).toHaveBeenCalledWith('co-1', 'int-1');

    await controller.deleteMapping({ id: 'co-1' } as any, 'int-1', 'map-1');
    expect(service.deleteMapping).toHaveBeenCalledWith('co-1', 'int-1', 'map-1');
  });

  it('delegates webhook handling to the service', async () => {
    const raw = Buffer.from('{}');
    const headers = { 'x-signature': 'sig' };
    const body = { action: 'hire' };
    await controller.handleWebhook('int-1', raw, headers, body);
    expect(service.handleWebhook).toHaveBeenCalledWith('int-1', raw, headers, body);
  });
});
