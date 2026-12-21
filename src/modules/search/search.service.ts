import { Injectable } from '@nestjs/common';
import { Prisma, User, UserRole } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';

type SearchResultGroups = {
  engagements: Array<{
    id: string;
    jobTitle: string;
    status: string;
    companyAddress: string;
    recruiterAddress: string;
    createdAt: Date;
  }>;
  milestones: Array<{
    id: string;
    engagementId: string;
    name: string;
    status: string;
    milestoneIndex: number;
  }>;
  recruiters: Array<{
    id: string;
    name: string | null;
    stellarAddress: string | null;
  }>;
  comments: Array<{
    id: string;
    engagementId: string;
    body: string;
    authorId: string;
    createdAt: Date;
  }>;
};

@Injectable()
export class SearchService {
  constructor(private readonly prisma: PrismaService) {}

  async search(user: User, q: string, limitPerType: number): Promise<SearchResultGroups> {
    const term = q.trim();
    if (!term) {
      return { engagements: [], milestones: [], recruiters: [], comments: [] };
    }

    const isAdmin = user.role === UserRole.ADMIN;
    const addr = user.stellarAddress ?? '';

    const [engagements, milestones, recruiters, comments] = await Promise.all([
      this.searchEngagements(term, limitPerType, isAdmin, addr),
      this.searchMilestones(term, limitPerType, isAdmin, addr),
      this.searchRecruiters(term, limitPerType),
      this.searchComments(term, limitPerType, isAdmin, addr),
    ]);

    return { engagements, milestones, recruiters, comments };
  }

  private async searchEngagements(term: string, limit: number, isAdmin: boolean, addr: string) {
    // Reuse the generated tsvector + GIN index (search_vector) for ranked matching.
    // Access control is enforced in the WHERE clause.
    if (isAdmin) {
      return this.prisma.$queryRaw<Array<{
        id: string;
        jobTitle: string;
        status: string;
        companyAddress: string;
        recruiterAddress: string;
        createdAt: Date;
      }>>(Prisma.sql`
        SELECT "id", "jobTitle", "status", "companyAddress", "recruiterAddress", "createdAt"
        FROM "engagements"
        WHERE "search_vector" @@ plainto_tsquery('english', ${term})
           OR "jobTitle" ILIKE ${'%' + term + '%'}
        ORDER BY
          CASE WHEN "search_vector" @@ plainto_tsquery('english', ${term})
               THEN ts_rank("search_vector", plainto_tsquery('english', ${term}))
               ELSE 0 END DESC,
          "createdAt" DESC
        LIMIT ${limit}
      `);
    }

    return this.prisma.$queryRaw<Array<{
      id: string;
      jobTitle: string;
      status: string;
      companyAddress: string;
      recruiterAddress: string;
      createdAt: Date;
    }>>(Prisma.sql`
      SELECT "id", "jobTitle", "status", "companyAddress", "recruiterAddress", "createdAt"
      FROM "engagements"
      WHERE (
          "search_vector" @@ plainto_tsquery('english', ${term})
          OR "jobTitle" ILIKE ${'%' + term + '%'}
        )
        AND ("companyAddress" = ${addr} OR "recruiterAddress" = ${addr} OR "arbiterAddress" = ${addr})
      ORDER BY
        CASE WHEN "search_vector" @@ plainto_tsquery('english', ${term})
             THEN ts_rank("search_vector", plainto_tsquery('english', ${term}))
             ELSE 0 END DESC,
        "createdAt" DESC
      LIMIT ${limit}
    `);
  }

  private async searchMilestones(term: string, limit: number, isAdmin: boolean, addr: string) {
    const where: Prisma.MilestoneWhereInput = {
      name: { contains: term, mode: 'insensitive' },
      ...(isAdmin
        ? {}
        : {
            engagement: {
              OR: [
                { companyAddress: addr },
                { recruiterAddress: addr },
                { arbiterAddress: addr },
              ],
            },
          }),
    };

    return this.prisma.milestone.findMany({
      where,
      select: {
        id: true,
        engagementId: true,
        name: true,
        status: true,
        milestoneIndex: true,
      },
      orderBy: { updatedAt: 'desc' },
      take: limit,
    });
  }

  private async searchRecruiters(term: string, limit: number) {
    return this.prisma.user.findMany({
      where: {
        role: UserRole.RECRUITER,
        name: { contains: term, mode: 'insensitive' },
      },
      select: {
        id: true,
        name: true,
        stellarAddress: true,
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  private async searchComments(term: string, limit: number, isAdmin: boolean, addr: string) {
    const where: Prisma.EngagementCommentWhereInput = {
      body: { contains: term, mode: 'insensitive' },
      ...(isAdmin
        ? {}
        : {
            engagement: {
              OR: [
                { companyAddress: addr },
                { recruiterAddress: addr },
                { arbiterAddress: addr },
              ],
            },
          }),
    };

    return this.prisma.engagementComment.findMany({
      where,
      select: {
        id: true,
        engagementId: true,
        body: true,
        authorId: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }
}
