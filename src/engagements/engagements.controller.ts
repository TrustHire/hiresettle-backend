import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
  BadRequestException,
  Optional,
  Inject,
} from '@nestjs/common';
import { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { EngagementsService } from './engagements.service';
import { ListEngagementsQueryDto } from './dto/list-engagements-query.dto';
import { CreateEngagementProposalDto } from './dto/create-engagement-proposal.dto';
import { PrismaService } from '../common/prisma/prisma.service';
import { assertCanAccessShortlist } from './shortlist.util';

@Controller('engagements')
@UseGuards(JwtAuthGuard)
export class EngagementsController {
  constructor(
    private readonly engagementsService: EngagementsService,
    @Optional() @Inject(PrismaService) private readonly prisma?: PrismaService,
  ) {}

  @Get()
  async list(@Req() req, @Query() query: ListEngagementsQueryDto) {
    return this.engagementsService.list(req.user.companyId, query);
  }

  @Get('export.csv')
  async exportCsv(
    @Req() req,
    @Query() query: ListEngagementsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="engagements.csv"',
    );

    const stream = await this.engagementsService.streamCsv(
      req.user.companyId,
      query,
    );

    stream.on('error', (err) => {
      if (!res.headersSent) {
        res.status(500).end();
      } else {
        res.destroy(err);
      }
    });

    stream.pipe(res);
  }

  @Get(':id')
  async detail(@Req() req, @Param('id') id: string) {
    return this.engagementsService.getDetail(req.user.companyId, id);
  }

  @Post(':id/proposals')
  async createProposal(
    @Req() req,
    @Param('id') id: string,
    @Body() dto: CreateEngagementProposalDto,
  ) {
    return this.engagementsService.createProposal(req.user, id, dto);
  }

  @Post(':id/proposals/:proposalId/accept')
  async acceptProposal(
    @Req() req,
    @Param('id') id: string,
    @Param('proposalId') proposalId: string,
  ) {
    return this.engagementsService.acceptProposal(req.user, id, proposalId);
  }

  @Post(':id/proposals/:proposalId/reject')
  async rejectProposal(
    @Req() req,
    @Param('id') id: string,
    @Param('proposalId') proposalId: string,
  ) {
    return this.engagementsService.rejectProposal(req.user, id, proposalId);
  }

  private ensureShortlistAccess(req: any) {
    const role = req?.user?.role || req?.user?.companyRole || (req?.user?.companyId ? 'COMPANY' : undefined);
    assertCanAccessShortlist(role);
  }

  @Get(':id/shortlist')
  async listShortlist(@Req() req: any, @Param('id') engagementId: string) {
    this.ensureShortlistAccess(req);
    if (!this.prisma) throw new BadRequestException('Shortlist storage unavailable');
    return (this.prisma as any).recruiterShortlist.findMany({
      where: { engagementId },
      orderBy: { createdAt: 'desc' },
    });
  }

  @Post(':id/shortlist')
  async addToShortlist(
    @Req() req: any,
    @Param('id') engagementId: string,
    @Body() body: { recruiterId?: string; note?: string },
  ) {
    this.ensureShortlistAccess(req);
    if (!this.prisma) throw new BadRequestException('Shortlist storage unavailable');
    if (!body?.recruiterId) throw new BadRequestException('recruiterId is required');
    return (this.prisma as any).recruiterShortlist.upsert({
      where: { engagementId_recruiterId: { engagementId, recruiterId: body.recruiterId } },
      update: { note: body.note ?? undefined },
      create: {
        engagementId,
        recruiterId: body.recruiterId,
        note: body.note ?? null,
        createdById: req?.user?.id || 'system',
      },
    });
  }

  @Patch(':id/shortlist/:recruiterId')
  async updateShortlistNote(
    @Req() req: any,
    @Param('id') engagementId: string,
    @Param('recruiterId') recruiterId: string,
    @Body() body: { note?: string },
  ) {
    this.ensureShortlistAccess(req);
    if (!this.prisma) throw new BadRequestException('Shortlist storage unavailable');
    return (this.prisma as any).recruiterShortlist.update({
      where: { engagementId_recruiterId: { engagementId, recruiterId } },
      data: { note: body?.note ?? null },
    });
  }

  @Delete(':id/shortlist/:recruiterId')
  async removeFromShortlist(
    @Req() req: any,
    @Param('id') engagementId: string,
    @Param('recruiterId') recruiterId: string,
  ) {
    this.ensureShortlistAccess(req);
    if (!this.prisma) throw new BadRequestException('Shortlist storage unavailable');
    await (this.prisma as any).recruiterShortlist.delete({
      where: { engagementId_recruiterId: { engagementId, recruiterId } },
    }).catch(() => null);
    return { ok: true };
  }

  @Post(':id/shortlist/:recruiterId/invite')
  async inviteFromShortlist(
    @Req() req: any,
    @Param('id') engagementId: string,
    @Param('recruiterId') recruiterId: string,
  ) {
    this.ensureShortlistAccess(req);
    if (!this.prisma) throw new BadRequestException('Shortlist storage unavailable');
    const item = await (this.prisma as any).recruiterShortlist.findUnique({
      where: { engagementId_recruiterId: { engagementId, recruiterId } },
    });
    if (!item) {
      throw new BadRequestException('Recruiter is not on the shortlist');
    }
    // Invite straight from the shortlist. Actual invite delivery is handled by the invites flow.
    return { ok: true, engagementId, recruiterId, invited: true };
  }
}
