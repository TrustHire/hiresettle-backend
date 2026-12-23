import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CreatePortfolioEntryDto, UpdatePortfolioEntryDto } from './dto/portfolio-entry.dto';

@Injectable()
export class PortfolioService {
  constructor(private readonly prisma: PrismaService) {}

  async listEntries(recruiterId: string, viewerId?: string) {
    const entries = await this.prisma.recruiterPortfolioEntry.findMany({
      where: { recruiterId },
      orderBy: { year: 'desc' },
      select: {
        id: true,
        role: true,
        industry: true,
        year: true,
        createdAt: true,
        engagementId: true,
      },
    });

    const engagementIds = entries
      .map((entry) => entry.engagementId)
      .filter((id): id is string => Boolean(id));

    if (engagementIds.length === 0) {
      return entries.map(({ engagementId: _engagementId, ...rest }) => rest);
    }

    const engagements = await this.prisma.engagement.findMany({
      where: { id: { in: engagementIds } },
      select: { id: true, confidential: true, recruiterId: true, ndaAcceptedAt: true },
    });

    const engagementById = new Map(engagements.map((engagement) => [engagement.id, engagement]));

    return entries
      .filter((entry) => {
        if (!entry.engagementId) return true;
        const engagement = engagementById.get(entry.engagementId);
        if (!engagement || !engagement.confidential) return true;
        // Confidential engagements are only visible to the accepted recruiter
        // (or the recruiter who owns the portfolio) once the NDA is accepted.
        const isAcceptedRecruiter =
          Boolean(engagement.ndaAcceptedAt) &&
          (engagement.recruiterId === recruiterId || (viewerId !== undefined && engagement.recruiterId === viewerId));
        return isAcceptedRecruiter;
      })
      .map(({ engagementId: _engagementId, ...rest }) => rest);
  }

  async createEntry(recruiterId: string, dto: CreatePortfolioEntryDto) {
    return this.prisma.recruiterPortfolioEntry.create({
      data: { recruiterId, role: dto.role, industry: dto.industry, year: dto.year },
      select: { id: true, role: true, industry: true, year: true, createdAt: true },
    });
  }

  async updateEntry(recruiterId: string, entryId: string, dto: UpdatePortfolioEntryDto) {
    const entry = await this.prisma.recruiterPortfolioEntry.findUnique({ where: { id: entryId } });
    if (!entry) throw new NotFoundException('Portfolio entry not found');
    if (entry.recruiterId !== recruiterId) throw new ForbiddenException('Not your portfolio entry');

    return this.prisma.recruiterPortfolioEntry.update({
      where: { id: entryId },
      data: { ...(dto.role !== undefined && { role: dto.role }), ...(dto.industry !== undefined && { industry: dto.industry }), ...(dto.year !== undefined && { year: dto.year }) },
      select: { id: true, role: true, industry: true, year: true, updatedAt: true },
    });
  }

  async deleteEntry(recruiterId: string, entryId: string) {
    const entry = await this.prisma.recruiterPortfolioEntry.findUnique({ where: { id: entryId } });
    if (!entry) throw new NotFoundException('Portfolio entry not found');
    if (entry.recruiterId !== recruiterId) throw new ForbiddenException('Not your portfolio entry');

    await this.prisma.recruiterPortfolioEntry.delete({ where: { id: entryId } });
  }
}
