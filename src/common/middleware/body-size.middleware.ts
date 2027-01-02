import { Request, Response, NextFunction } from 'express';

/**
 * Default maximum request body size (100 KB) applied to all routes.
 */
export const DEFAULT_BODY_LIMIT_BYTES = 100 * 1024;

/**
 * Larger limit (10 MB) allowed for CSV/JSON import routes.
 */
export const IMPORT_BODY_LIMIT_BYTES = 10 * 1024 * 1024;

/**
 * Routes that are permitted to receive larger request bodies.
 * Matched against the request path (case-insensitive).
 */
const IMPORT_ROUTE_PATTERNS: RegExp[] = [
  /\/import(\/|$)/i,
  /\/imports(\/|$)/i,
  /\/csv(\/|$)/i,
  /\/bulk(\/|$)/i,
];

function isImportRoute(path: string): boolean {
  return IMPORT_ROUTE_PATTERNS.some((pattern) => pattern.test(path));
}

function getContentLength(req: Request): number | null {
  const header = req.headers['content-length'];
  if (header === undefined) {
    return null;
  }
  const value = Array.isArray(header) ? header[0] : header;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Express middleware enforcing per-route request body size limits.
 *
 * - Import routes (CSV/JSON) may send up to IMPORT_BODY_LIMIT_BYTES.
 * - All other routes are limited to DEFAULT_BODY_LIMIT_BYTES.
 * - Oversized bodies are rejected with HTTP 413.
 */
export function bodySizeLimit(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const limit = isImportRoute(req.path || req.originalUrl || '')
    ? IMPORT_BODY_LIMIT_BYTES
    : DEFAULT_BODY_LIMIT_BYTES;

  const contentLength = getContentLength(req);
  if (contentLength !== null && contentLength > limit) {
    res.status(413).json({
      statusCode: 413,
      error: 'Payload Too Large',
      message: `Request body exceeds the allowed limit of ${limit} bytes`,
    });
    return;
  }

  // Guard against chunked/streamed bodies that omit Content-Length.
  let received = 0;
  let rejected = false;

  const onData = (chunk: Buffer | string): void => {
    if (rejected) {
      return;
    }
    received += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
    if (received > limit) {
      rejected = true;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      res.status(413).json({
        statusCode: 413,
        error: 'Payload Too Large',
        message: `Request body exceeds the allowed limit of ${limit} bytes`,
      });
      req.resume();
    }
  };

  const onEnd = (): void => {
    req.removeListener('data', onData);
    if (!rejected) {
      next();
    }
  };

  req.on('data', onData);
  req.on('end', onEnd);
}

export default bodySizeLimit;
