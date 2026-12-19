import { ArgumentsHost, HttpStatus } from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { TooManyRequestsHeadersFilter } from './too-many-requests-headers.filter';

describe('TooManyRequestsHeadersFilter', () => {
  let filter: TooManyRequestsHeadersFilter;
  let headers: Record<string, string>;
  let mockJson: jest.Mock;
  let mockStatus: jest.Mock;
  let mockResponse: any;
  let host: ArgumentsHost;

  beforeEach(() => {
    filter = new TooManyRequestsHeadersFilter();
    headers = {};
    mockJson = jest.fn();
    mockStatus = jest.fn().mockReturnValue({ json: mockJson });
    mockResponse = {
      getHeader: jest.fn((key: string) => headers[key]),
      setHeader: jest.fn((key: string, value: string) => {
        headers[key] = value;
      }),
      status: mockStatus,
    };

    host = {
      getType: jest.fn().mockReturnValue('http'),
      switchToHttp: jest.fn().mockReturnValue({
        getResponse: () => mockResponse,
        getRequest: () => ({ url: '/api/resource' }),
      }),
    } as unknown as ArgumentsHost;
  });

  it('returns exception unchanged for non-http contexts', () => {
    (host.getType as jest.Mock).mockReturnValue('ws');
    const err = new ThrottlerException();
    expect(filter.catch(err, host)).toBe(err);
  });

  it('sets default rate-limit headers when absent', () => {
    const err = new ThrottlerException();
    filter.catch(err, host);

    expect(headers['Retry-After']).toBe('60');
    expect(headers['X-RateLimit-Limit']).toBe('100');
    expect(headers['X-RateLimit-Remaining']).toBe('0');
    expect(headers['X-RateLimit-Reset']).toBeDefined();
    expect(mockStatus).toHaveBeenCalledWith(HttpStatus.TOO_MANY_REQUESTS);
    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        path: '/api/resource',
      }),
    );
  });

  it('uses context ttl/limit and does not overwrite existing headers', () => {
    headers['Retry-After'] = '15';
    const err = new ThrottlerException() as any;
    err.context = { ttl: 30000, limit: 20 };

    filter.catch(err, host);

    expect(headers['Retry-After']).toBe('15');
    expect(headers['X-RateLimit-Limit']).toBe('20');
    expect(headers['X-RateLimit-Remaining']).toBe('0');
  });
});
