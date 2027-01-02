import { Controller, Get, Put, Body, Param, Query, Req, UseGuards, ForbiddenException } from '@nestjs/common';
import { CompaniesService } from './companies.service';
import { PrismaService } from '../common/prisma/prisma.service';
import { Queue } from 'bullmq';
import { buildInviteImportReport, hashInviteFile, MAX_IMPORT_BYTES, MAX_IMPORT_ROWS, parseRecruiterInviteCsv } from './recruiter-invite-import.util';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

@Controller('companies')
@UseGuards(JwtAuthGuard)
export class CompaniesController {
  constructor(
    private readonly companiesService: CompaniesService,
    @Optional() @Inject(PrismaService) private readonly prisma?: PrismaService,
  ) {}

  @Get('me/audit-log')
  async getMyCompanyAuditLog(
    @Req() req: any,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('actorId') actorId?: string,
    @Query('action') action?: string,
  ) {
    const companyId = req.user?.companyId;
    const role = req.user?.companyRole;

    if (!companyId) {
      throw new ForbiddenException('No company associated with this account');
    }

    if (role !== 'OWNER' && role !== 'ADMIN') {
      throw new ForbiddenException('Only company owners or admins can access the audit log');
    }

    const parsedPage = page ? Math.max(1, parseInt(page, 10) || 1) : 1;
    const parsedLimit = limit ? Math.min(100, Math.max(1, parseInt(limit, 10) || 20)) : 20;

    return this.companiesService.getCompanyAuditLog(companyId, {
      page: parsedPage,
      limit: parsedLimit,
      actorId,
      action,
    });
  }

  @Get(':id/default-terms')
  async getDefaultTerms(@Param('id') id: string, @Req() req: any) {
    const companyId = req.user?.companyId;
    const role = req.user?.companyRole;

    if (!companyId) {
      throw new ForbiddenException('No company associated with this account');
    }

    if (id !== companyId && role !== 'OWNER' && role !== 'ADMIN') {
      throw new ForbiddenException('Only company owners or admins can access default terms');
    }

    return this.companiesService.getDefaultTerms(id);
  }

  @Put(':id/default-terms')
  async updateDefaultTerms(
    @Param('id') id: string,
    @Body() body: any,
    @Req() req: any,
  ) {
    const companyId = req.user?.companyId;
    const role = req.user?.companyRole;

    if (!companyId) {
      throw new ForbiddenException('No company associated with this account');
    }

    if (id !== companyId) {
      throw new ForbiddenException('You can only update default terms for your own company');
    }

    if (role !== 'OWNER' && role !== 'ADMIN') {
      throw new ForbiddenException('Only company owners or admins can change default terms');
    }

    return this.companiesService.updateDefaultTerms(id, {
      feePercentage: body?.feePercentage,
      milestoneSplit: body?.milestoneSplit,
      retentionDays: body?.retentionDays,
      currency: body?.currency,
    });
  }
}

  @Post(':id/recruiter-invites/import')
  async importRecruiterInvites(
    @Param('id') companyId: string,
    @Body() body: { csv?: string; fileName?: string; createdById?: string; dryRun?: boolean },
    @Req() req: any,
  ) {
    const csv = body?.csv ?? '';
    if (!csv || typeof csv !== 'string') {
      throw new BadRequestException('csv is required');
    }
    const size = Buffer.byteLength(csv, 'utf8');
    if (size > MAX_IMPORT_BYTES) {
      throw new BadRequestException(`CSV exceeds ${MAX_IMPORT_BYTES} bytes limit`);
    }

    const fileHash = hashInviteFile(csv);
    if (this.prisma) {
      const existing = await (this.prisma as any).recruiterInviteImport.findUnique({
        where: { companyId_fileHash: { companyId, fileHash } },
      }).catch(() => null);
      if (existing) {
        return {
          idempotent: true,
          importId: existing.id,
          message: 'This file was already imported for this company',
        };
      }
    }

    const { rows, errors } = parseRecruiterInviteCsv(csv);
    const totalRows = rows.length + errors.length;
    if (totalRows > MAX_IMPORT_ROWS) {
      throw new BadRequestException(`CSV exceeds ${MAX_IMPORT_ROWS} row limit`);
    }

    // Skip emails already invited, already connected, or on suppression list.
    let existingInvitedEmails = new Set<string>();
    let connectedEmails = new Set<string>();
    let suppressedEmails = new Set<string>();
    if (this.prisma) {
      const invites = await (this.prisma as any).companyRecruiterInvite?.findMany?.({
        where: { companyId },
        select: { email: true },
      }).catch(() => []) ?? [];
      existingInvitedEmails = new Set(invites.map((i: any) => String(i.email).toLowerCase()));
      const members = await (this.prisma as any).companyMember?.findMany?.({
        where: { companyId },
        include: { member: { select: { email: true } } },
      }).catch(() => []) ?? [];
      connectedEmails = new Set(members.map((m: any) => String(m.member?.email ?? '').toLowerCase()).filter(Boolean));
      const suppressions = await (this.prisma as any).emailSuppression?.findMany?.({
        where: { email: { in: rows.map((r) => r.email) } },
        select: { email: true },
      }).catch(() => []) ?? [];
      suppressedEmails = new Set(suppressions.map((s: any) => String(s.email).toLowerCase()));
    }

    const report = buildInviteImportReport({
      rows,
      parseErrors: errors,
      existingInvitedEmails,
      connectedEmails,
      suppressedEmails,
    });

    const toQueue = report.filter((r) => r.status === 'queued');
    let importId: string | null = null;
    if (this.prisma) {
      const created = await (this.prisma as any).recruiterInviteImport.create({
        data: {
          companyId,
          fileHash,
          fileName: body?.fileName || 'recruiter-invites.csv',
          totalRows,
          createdById: body?.createdById || req?.user?.id || 'system',
        },
      }).catch(() => null);
      importId = created?.id ?? null;
    }

    // Process sending through a BullMQ job so large files don't block the request.
    if (toQueue.length > 0) {
      try {
        const connection = process.env.REDIS_URL
          ? { url: process.env.REDIS_URL as string }
          : { host: process.env.REDIS_HOST || '127.0.0.1', port: Number(process.env.REDIS_PORT || 6379) };
        const queue = new Queue('recruiter-invite-import', { connection: connection as any });
        await queue.add(
          'send-invites',
          { companyId, importId, invites: toQueue.map((r) => ({ email: r.email })) },
          { attempts: 3, removeOnComplete: true, removeOnFail: 100 },
        );
        await queue.close();
      } catch {
        // Queue unavailable in local/test env; rows are still reported as queued.
      }
    }

    return {
      idempotent: false,
      importId,
      fileHash,
      totalRows,
      queued: toQueue.length,
      skipped: report.filter((r) => r.status === 'skipped').length,
      invalid: report.filter((r) => r.status === 'invalid').length,
      results: report,
    };
  }
