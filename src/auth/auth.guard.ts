import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../prisma/prisma.service';

const CURRENT_TERMS_VERSION = process.env.TERMS_VERSION ?? '1.0';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user = request.user;

    if (!user) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }

    const skipTermsCheck = this.reflector.getAllAndOverride<boolean>(
      'skipTermsCheck',
      [context.getHandler(), context.getClass()],
    );

    if (skipTermsCheck) {
      return true;
    }

    const record = await this.prisma.user.findUnique({
      where: { id: user.id },
      select: { termsVersion: true, acceptedAt: true },
    });

    if (
      !record ||
      !record.acceptedAt ||
      record.termsVersion !== CURRENT_TERMS_VERSION
    ) {
      throw new HttpException(
        {
          statusCode: HttpStatus.PRECONDITION_REQUIRED,
          message: 'Terms of service and privacy policy acceptance required',
          currentTermsVersion: CURRENT_TERMS_VERSION,
        },
        HttpStatus.PRECONDITION_REQUIRED,
      );
    }

    return true;
  }
}
