import { ArgumentsHost, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { HttpExceptionFilter } from './http-exception.filter';

describe('HttpExceptionFilter', () => {
  let filter: HttpExceptionFilter;
  let mockJson: jest.Mock;
  let mockStatus: jest.Mock;
  let mockGetResponse: jest.Mock;
  let mockGetRequest: jest.Mock;
  let host: ArgumentsHost;

  beforeEach(() => {
    filter = new HttpExceptionFilter();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    mockJson = jest.fn();
    mockStatus = jest.fn().mockReturnValue({ json: mockJson });
    mockGetResponse = jest.fn().mockReturnValue({ status: mockStatus });
    mockGetRequest = jest.fn().mockReturnValue({ method: 'GET', url: '/test' });

    host = {
      getType: jest.fn().mockReturnValue('http'),
      switchToHttp: jest.fn().mockReturnValue({
        getResponse: mockGetResponse,
        getRequest: mockGetRequest,
      }),
    } as unknown as ArgumentsHost;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns exception unchanged for non-http contexts', () => {
    (host.getType as jest.Mock).mockReturnValue('graphql');
    const err = new Error('gql error');
    expect(filter.catch(err, host)).toBe(err);
    expect(mockStatus).not.toHaveBeenCalled();
  });

  it('formats HttpException with string response', () => {
    const err = new HttpException('Forbidden resource', HttpStatus.FORBIDDEN);
    filter.catch(err, host);

    expect(mockStatus).toHaveBeenCalledWith(HttpStatus.FORBIDDEN);
    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        statusCode: HttpStatus.FORBIDDEN,
        path: '/test',
        message: 'Forbidden resource',
      }),
    );
  });

  it('extracts message from object response (e.g. validation errors)', () => {
    const err = new HttpException(
      { message: ['email must be an email'], error: 'Bad Request' },
      HttpStatus.BAD_REQUEST,
    );
    filter.catch(err, host);

    expect(mockStatus).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        statusCode: HttpStatus.BAD_REQUEST,
        message: ['email must be an email'],
      }),
    );
  });

  it('maps unknown errors to 500 and logs the error', () => {
    const err = new Error('Unexpected failure');
    filter.catch(err, host);

    expect(mockStatus).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
        message: 'Internal server error',
      }),
    );
    expect(Logger.prototype.error).toHaveBeenCalled();
  });
});
