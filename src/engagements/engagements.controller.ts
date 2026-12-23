import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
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
import { CreateInterviewDto } from './dto/create-interview.dto';
import { UpdateInterviewDto } from './dto/update-interview.dto';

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

  @Post(':id/top-up')
  async topUp(
    @Req() req,
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.engagementsService.topUp(req.user, id, idempotencyKey);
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

  @Post(':id/candidates/:candidateId/interviews')
  async createInterview(
    @Req() req,
    @Param('id') id: string,
    @Param('candidateId') candidateId: string,
    @Body() dto: CreateInterviewDto,
  ) {
    return this.engagementsService.createInterview(
      req.user,
      id,
      candidateId,
      dto,
    );
  }

  @Patch(':id/candidates/:candidateId/interviews/:interviewId')
  async updateInterview(
    @Req() req,
    @Param('id') id: string,
    @Param('candidateId') candidateId: string,
    @Param('interviewId') interviewId: string,
    @Body() dto: UpdateInterviewDto,
  ) {
    return this.engagementsService.updateInterview(
      req.user,
      id,
      candidateId,
      interviewId,
      dto,
    );
  }
}
