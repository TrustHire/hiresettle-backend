import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { PrismaService } from '../common/prisma/prisma.service';

export interface UnsubscribePayload {
  email: string;
  category?: string;
  iat: number;
}

export interface ListUnsubscribeHeaders {
  'List-Unsubscribe': string;
  'List-Unsubscribe-Post': string;
}

/**
 * Issue #490: One-click List-Unsubscribe (RFC 8058) signing, header generation,
 * and preference updates.
 */
@Injectable()
export class UnsubscribeService {
  private readonly logger = new Logger(UnsubscribeService.name);
  private readonly secret: string;
  private readonly baseUrl: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    this.secret = this.configService.get<string>(
      'UNSUBSCRIBE_SECRET',
      this.configService.get<string>('JWT_SECRET', 'dev-unsubscribe-secret'),
    );
    this.baseUrl = this.configService
      .get<string>('APP_BASE_URL', 'http://localhost:3000')
      .replace(/\/+$/, '');
  }

  signToken(email: string, category = 'all'): string {
    const payload: UnsubscribePayload = {
      email: email.toLowerCase().trim(),
      category,
      iat: Math.floor(Date.now() / 1000),
    };
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = this.hmac(encoded);
    return `${encoded}.${sig}`;
  }

  verifyToken(token: string): UnsubscribePayload {
    const parts = token?.split('.');
    if (!parts || parts.length !== 2) {
      throw new UnauthorizedException('Invalid unsubscribe token');
    }
    const [encoded, sig] = parts;
    const expected = this.hmac(encoded);

    const sigBuf = Buffer.from(sig);
    const expectedBuf = Buffer.from(expected);
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      throw new UnauthorizedException('Invalid unsubscribe token signature');
    }

    try {
      const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as UnsubscribePayload;
      if (!payload?.email || typeof payload.email !== 'string') {
        throw new Error('Missing email');
      }
      return payload;
    } catch {
      throw new UnauthorizedException('Malformed unsubscribe token payload');
    }
  }

  buildHeaders(email: string, category = 'all'): ListUnsubscribeHeaders {
    const token = this.signToken(email, category);
    const url = `${this.baseUrl}/email/unsubscribe?token=${encodeURIComponent(token)}`;
    return {
      'List-Unsubscribe': `<${url}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    };
  }

  async unsubscribe(token: string): Promise<{ unsubscribed: true; email: string; category: string }> {
    const payload = this.verifyToken(token);
    const email = payload.email.toLowerCase().trim();
    const category = payload.category || 'all';

    // Update notification preferences if the user/preference model exists.
    try {
      const db = this.prisma as any;
      if (db.notificationPreference && db.user) {
        const user = await db.user.findUnique({ where: { email }, select: { id: true } });
        if (user) {
          await db.notificationPreference.upsert({
            where: { userId: user.id },
            update: { emailEnabled: false },
            create: { userId: user.id, emailEnabled: false },
          });
        }
      }
    } catch (err) {
      this.logger.warn(
        `Could not update notification preferences for ${email}: ${(err as Error).message}`,
      );
    }

    this.logger.log(`Processed one-click unsubscribe for ${email} (category=${category})`);
    return { unsubscribed: true, email, category };
  }

  private hmac(data: string): string {
    return crypto.createHmac('sha256', this.secret).update(data).digest('base64url');
  }
}
