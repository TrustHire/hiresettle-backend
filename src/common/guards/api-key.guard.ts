import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiKeysService } from '../../modules/auth/api-keys.service';

/**
 * Authenticates requests via the `X-Api-Key` header.
 * Rejects missing, unknown, revoked, or expired keys.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private readonly apiKeys: ApiKeysService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const rawKey =
      request.headers['x-api-key'] ??
      request.headers['X-Api-Key'];

    if (!rawKey || typeof rawKey !== 'string') {
      throw new UnauthorizedException('API key required');
    }

    let apiKey: any;
    try {
      apiKey = await this.apiKeys.authenticate(rawKey);
    } catch (err) {
      throw new UnauthorizedException(
        err instanceof Error ? err.message : 'Invalid API key',
      );
    }

    const expiresAt = apiKey?.expiresAt ?? null;
    if (expiresAt !== null && expiresAt !== undefined) {
      const expiry = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
      if (!Number.isNaN(expiry.getTime()) && expiry.getTime() <= Date.now()) {
        throw new UnauthorizedException({
          statusCode: 401,
          error: 'Unauthorized',
          code: 'API_KEY_EXPIRED',
          message: 'API key has expired',
        });
      }
    }

    request.user = apiKey;
    return true;
  }
}