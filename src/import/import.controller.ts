import { Controller, Post, Body, HttpException, HttpStatus, UseInterceptors, NestInterceptor, ExecutionContext, CallHandler } from '@nestjs/common';
import { Observable } from 'rxjs';

const DEFAULT_BODY_LIMIT_BYTES = 100 * 1024; // 100 KB strict default
const IMPORT_BODY_LIMIT_BYTES = 10 * 1024 * 1024; // 10 MB for CSV/JSON imports

function bodySizeInBytes(body: unknown): number {
  if (body === undefined || body === null) {
    return 0;
  }
  if (typeof body === 'string') {
    return Buffer.byteLength(body, 'utf8');
  }
  try {
    return Buffer.byteLength(JSON.stringify(body), 'utf8');
  } catch {
    return 0;
  }
}

function enforceBodyLimit(limitBytes: number): NestInterceptor {
  return {
    intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
      const request = context.switchToHttp().getRequest();
      const size = bodySizeInBytes(request?.body);
      if (size > limitBytes) {
        throw new HttpException(
          {
            statusCode: HttpStatus.PAYLOAD_TOO_LARGE,
            message: `Request body too large: ${size} bytes exceeds limit of ${limitBytes} bytes`,
            error: 'Payload Too Large',
          },
          HttpStatus.PAYLOAD_TOO_LARGE,
        );
      }
      return next.handle();
    },
  };
}

@Controller('import')
export class ImportController {
  @Post('csv')
  @UseInterceptors(enforceBodyLimit(IMPORT_BODY_LIMIT_BYTES))
  importCsv(@Body() body: unknown) {
    return { imported: true, format: 'csv', body };
  }

  @Post('json')
  @UseInterceptors(enforceBodyLimit(IMPORT_BODY_LIMIT_BYTES))
  importJson(@Body() body: unknown) {
    return { imported: true, format: 'json', body };
  }
}

export { DEFAULT_BODY_LIMIT_BYTES, IMPORT_BODY_LIMIT_BYTES, enforceBodyLimit };
