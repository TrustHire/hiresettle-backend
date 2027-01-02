// http-exception.filter.ts
import {
  ExceptionFilter, Catch, ArgumentsHost,
  HttpException, HttpStatus, Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import * as en from '../i18n/errors/en.json';
import * as es from '../i18n/errors/es.json';
import * as fr from '../i18n/errors/fr.json';
import * as de from '../i18n/errors/de.json';

type ErrorTranslations = Record<string, string>;

const TRANSLATIONS: Record<string, ErrorTranslations> = {
  en: en as ErrorTranslations,
  es: es as ErrorTranslations,
  fr: fr as ErrorTranslations,
  de: de as ErrorTranslations,
};

const DEFAULT_LOCALE = 'en';

const STATUS_TO_CODE: Record<number, string> = {
  [HttpStatus.BAD_REQUEST]: 'VALIDATION_ERROR',
  [HttpStatus.UNPROCESSABLE_ENTITY]: 'VALIDATION_ERROR',
  [HttpStatus.UNAUTHORIZED]: 'UNAUTHORIZED',
  [HttpStatus.FORBIDDEN]: 'FORBIDDEN',
  [HttpStatus.NOT_FOUND]: 'NOT_FOUND',
  [HttpStatus.CONFLICT]: 'CONFLICT',
  [HttpStatus.TOO_MANY_REQUESTS]: 'TOO_MANY_REQUESTS',
  [HttpStatus.INTERNAL_SERVER_ERROR]: 'INTERNAL_SERVER_ERROR',
};

/**
 * Parse an Accept-Language header into an ordered list of locale tags,
 * highest quality first. Malformed entries are ignored.
 */
export function parseAcceptLanguage(header: string | string[] | undefined): string[] {
  if (!header) return [];
  const raw = Array.isArray(header) ? header.join(',') : header;

  const entries = raw
    .split(',')
    .map((part) => {
      const [tagPart, ...params] = part.trim().split(';');
      const tag = tagPart.trim().toLowerCase();
      if (!tag) return null;

      let quality = 1;
      for (const param of params) {
        const [key, value] = param.trim().split('=');
        if (key && key.trim().toLowerCase() === 'q' && value !== undefined) {
          const parsed = Number.parseFloat(value);
          if (!Number.isNaN(parsed)) quality = parsed;
        }
      }
      if (quality <= 0) return null;
      return { tag, quality };
    })
    .filter((entry): entry is { tag: string; quality: number } => entry !== null);

  entries.sort((a, b) => b.quality - a.quality);
  return entries.map((entry) => entry.tag);
}

/**
 * Resolve the best supported locale from an ordered list of candidate tags.
 * Matches exact tags first, then the primary language subtag (e.g. "es-MX" -> "es").
 */
export function resolveLocale(candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    const normalized = candidate.toLowerCase();
    if (TRANSLATIONS[normalized]) return normalized;

    const primary = normalized.split('-')[0];
    if (TRANSLATIONS[primary]) return primary;
  }
  return undefined;
}

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    // Let GraphQL (queries and WebSocket subscriptions) format its own errors.
    if (host.getType() !== 'http') return exception;

    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const status = exception instanceof HttpException
      ? exception.getStatus()
      : HttpStatus.INTERNAL_SERVER_ERROR;

    const rawResponse = exception instanceof HttpException
      ? exception.getResponse()
      : 'Internal server error';

    if (status === HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(
        `${request.method} ${request.url}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    const responseObject = typeof rawResponse === 'string'
      ? { message: rawResponse }
      : (rawResponse as Record<string, any>);

    const code: string = responseObject.code
      || STATUS_TO_CODE[status]
      || 'INTERNAL_SERVER_ERROR';

    const locale = this.resolveRequestLocale(request);
    const message = this.translate(code, locale, responseObject.message);

    response.status(status).json({
      success: false,
      statusCode: status,
      code,
      timestamp: new Date().toISOString(),
      path: request.url,
      message,
    });
  }

  private resolveRequestLocale(request: Request): string {
    const headerCandidates = parseAcceptLanguage(request.headers['accept-language']);
    const fromHeader = resolveLocale(headerCandidates);
    if (fromHeader) return fromHeader;

    const userLocale = (request as any).user?.locale;
    if (typeof userLocale === 'string') {
      const fromUser = resolveLocale([userLocale]);
      if (fromUser) return fromUser;
    }

    return DEFAULT_LOCALE;
  }

  private translate(code: string, locale: string, fallbackMessage: unknown): string {
    const localized = TRANSLATIONS[locale]?.[code];
    if (localized) return localized;

    const english = TRANSLATIONS[DEFAULT_LOCALE]?.[code];
    if (english) return english;

    if (typeof fallbackMessage === 'string') return fallbackMessage;
    if (fallbackMessage && typeof (fallbackMessage as any).message === 'string') {
      return (fallbackMessage as any).message;
    }
    return code;
  }
}