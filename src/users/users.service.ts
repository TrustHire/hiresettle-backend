import { Injectable, PreconditionFailedException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export const CURRENT_TERMS_VERSION = process.env.TERMS_VERSION ?? '1.0';

export interface TermsAcceptance {
  termsVersion: string;
  acceptedAt: Date;
}

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService) {}

  async findById(id: string) {
    return this.prisma.user.findUnique({ where: { id } });
  }

  async acceptTerms(id: string, termsVersion: string = CURRENT_TERMS_VERSION): Promise<TermsAcceptance> {
    const acceptedAt = new Date();
    await this.prisma.user.update({
      where: { id },
      data: { termsVersion, acceptedAt },
    });
    return { termsVersion, acceptedAt };
  }

  async hasAcceptedCurrentTerms(id: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: { termsVersion: true, acceptedAt: true },
    });
    return !!user && user.termsVersion === CURRENT_TERMS_VERSION && !!user.acceptedAt;
  }

  async assertTermsAccepted(id: string): Promise<void> {
    const accepted = await this.hasAcceptedCurrentTerms(id);
    if (!accepted) {
      throw new PreconditionFailedException({
        statusCode: 428,
        message: 'Terms of service and privacy policy acceptance required',
        requiredTermsVersion: CURRENT_TERMS_VERSION,
      });
    }
  }
}
