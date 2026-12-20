import { Injectable, NotFoundException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export interface DefaultEngagementTerms {
  feePercentage: number;
  milestoneSplit: number[];
  retentionDays: number;
  currency: string;
}

@Injectable()
export class CompaniesService {
  constructor(private readonly prisma: PrismaService) {}

  async findById(id: string) {
    const company = await this.prisma.company.findUnique({ where: { id } });
    if (!company) {
      throw new NotFoundException(`Company ${id} not found`);
    }
    return company;
  }

  async getDefaultTerms(id: string): Promise<DefaultEngagementTerms> {
    const company = await this.findById(id);
    return {
      feePercentage: company.defaultFeePercentage ?? 0,
      milestoneSplit: company.defaultMilestoneSplit ?? [],
      retentionDays: company.defaultRetentionDays ?? 0,
      currency: company.defaultCurrency ?? 'USD',
    };
  }

  async updateDefaultTerms(
    id: string,
    userId: string,
    terms: Partial<DefaultEngagementTerms>,
  ): Promise<DefaultEngagementTerms> {
    const company = await this.findById(id);
    const membership = await this.prisma.companyMember.findFirst({
      where: { companyId: id, userId },
    });
    if (
      !membership ||
      (membership.role !== 'OWNER' && membership.role !== 'ADMIN')
    ) {
      throw new ForbiddenException(
        'Only company owners and admins can change default terms',
      );
    }

    const updated = await this.prisma.company.update({
      where: { id },
      data: {
        defaultFeePercentage: terms.feePercentage ?? company.defaultFeePercentage,
        defaultMilestoneSplit: terms.milestoneSplit ?? company.defaultMilestoneSplit,
        defaultRetentionDays: terms.retentionDays ?? company.defaultRetentionDays,
        defaultCurrency: terms.currency ?? company.defaultCurrency,
      },
    });

    return {
      feePercentage: updated.defaultFeePercentage ?? 0,
      milestoneSplit: updated.defaultMilestoneSplit ?? [],
      retentionDays: updated.defaultRetentionDays ?? 0,
      currency: updated.defaultCurrency ?? 'USD',
    };
  }

  async mergeEngagementDefaults(
    companyId: string,
    requestValues: Partial<DefaultEngagementTerms>,
  ): Promise<{
    values: DefaultEngagementTerms;
    fromDefaults: string[];
  }> {
    const defaults = await this.getDefaultTerms(companyId);
    const fromDefaults: string[] = [];

    const pick = <K extends keyof DefaultEngagementTerms>(
      key: K,
    ): DefaultEngagementTerms[K] => {
      if (requestValues[key] !== undefined && requestValues[key] !== null) {
        return requestValues[key] as DefaultEngagementTerms[K];
      }
      fromDefaults.push(key);
      return defaults[key];
    };

    return {
      values: {
        feePercentage: pick('feePercentage'),
        milestoneSplit: pick('milestoneSplit'),
        retentionDays: pick('retentionDays'),
        currency: pick('currency'),
      },
      fromDefaults,
    };
  }
}
