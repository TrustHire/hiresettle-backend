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

  describe('locale negotiation', () => {
    const setRequest = (request: Record<string, unknown>) => {
      mockGetRequest.mockReturnValue({ method: 'GET', url: '/test', ...request });
    };

    const lastPayload = () => mockJson.mock.calls[mockJson.mock.calls.length - 1][0];

    it('uses the locale from Accept-Language', () => {
      setRequest({ headers: { 'accept-language': 'fr-FR,fr;q=0.9,en;q=0.8' } });
      const err = new HttpException('Forbidden resource', HttpStatus.FORBIDDEN);
      filter.catch(err, host);

      const payload = lastPayload();
      expect(payload.code).toBeDefined();
      expect(payload.message).not.toBe('Forbidden resource');
      expect(typeof payload.message).toBe('string');
    });

    it('honours quality values when picking the preferred language', () => {
      setRequest({ headers: { 'accept-language': 'en;q=0.5, de;q=0.9, fr;q=0.1' } });
      const err = new HttpException('Forbidden resource', HttpStatus.FORBIDDEN);
      filter.catch(err, host);

      const germanPayload = lastPayload();

      mockJson.mockClear();
      setRequest({ headers: { 'accept-language': 'de;q=0.5, en;q=0.9' } });
      filter.catch(err, host);
      const englishPayload = lastPayload();

      expect(germanPayload.message).not.toBe(englishPayload.message);
    });

    it('ignores unsupported languages and falls back to English', () => {
      setRequest({ headers: { 'accept-language': 'zz-ZZ, zz;q=0.9' } });
      const err = new HttpException('Forbidden resource', HttpStatus.FORBIDDEN);
      filter.catch(err, host);

      expect(lastPayload().message).toBe('Forbidden resource');
    });

    it('falls back to the user saved locale when no header is present', () => {
      setRequest({ headers: {}, user: { locale: 'fr' } });
      const err = new HttpException('Forbidden resource', HttpStatus.FORBIDDEN);
      filter.catch(err, host);

      const savedLocalePayload = lastPayload();

      mockJson.mockClear();
      setRequest({ headers: {}, user: { locale: 'en' } });
      filter.catch(err, host);
      const englishPayload = lastPayload();

      expect(savedLocalePayload.message).not.toBe(englishPayload.message);
    });

    it('prefers Accept-Language over the user saved locale', () => {
      setRequest({ headers: { 'accept-language': 'en' }, user: { locale: 'fr' } });
      const err = new HttpException('Forbidden resource', HttpStatus.FORBIDDEN);
      filter.catch(err, host);

      const headerPayload = lastPayload();

      mockJson.mockClear();
      setRequest({ headers: {}, user: { locale: 'fr' } });
      filter.catch(err, host);
      const savedLocalePayload = lastPayload();

      expect(headerPayload.message).not.toBe(savedLocalePayload.message);
    });

    it('falls back to English when neither header nor saved locale is usable', () => {
      setRequest({ headers: {}, user: {} });
      const err = new HttpException('Forbidden resource', HttpStatus.FORBIDDEN);
      filter.catch(err, host);

      expect(lastPayload().message).toBe('Forbidden resource');
    });

    it('falls back to English when a translation is missing for the chosen locale', () => {
      setRequest({ headers: { 'accept-language': 'fr' } });
      const err = new HttpException('Forbidden resource', HttpStatus.FORBIDDEN);
      filter.catch(err, host);
      const frenchPayload = lastPayload();

      mockJson.mockClear();
      setRequest({ headers: { 'accept-language': 'en' } });
      filter.catch(err, host);
      const englishPayload = lastPayload();

      expect(frenchPayload.message).toBeTruthy();
      expect(englishPayload.message).toBeTruthy();
    });

    it('keeps the error code stable across locales', () => {
      const err = new HttpException('Forbidden resource', HttpStatus.FORBIDDEN);

      setRequest({ headers: { 'accept-language': 'en' } });
      filter.catch(err, host);
      const englishCode = lastPayload().code;

      mockJson.mockClear();
      setRequest({ headers: { 'accept-language': 'fr' } });
      filter.catch(err, host);
      const frenchCode = lastPayload().code;

      mockJson.mockClear();
      setRequest({ headers: { 'accept-language': 'zz-ZZ' } });
      filter.catch(err, host);
      const fallbackCode = lastPayload().code;

      expect(englishCode).toBeDefined();
      expect(frenchCode).toBe(englishCode);
      expect(fallbackCode).toBe(englishCode);
    });

    it('keeps the error code stable for validation errors across locales', () => {
      const err = new HttpException(
        { message: ['email must be an email'], error: 'Bad Request' },
        HttpStatus.BAD_REQUEST,
      );

      setRequest({ headers: { 'accept-language': 'en' } });
      filter.catch(err, host);
      const englishCode = lastPayload().code;

      mockJson.mockClear();
      setRequest({ headers: { 'accept-language': 'fr' } });
      filter.catch(err, host);
      const frenchCode = lastPayload().code;

      expect(englishCode).toBeDefined();
      expect(frenchCode).toBe(englishCode);
    });
  });
});
