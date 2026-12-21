import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  UseGuards,
  Request,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
  ApiQuery,
} from '@nestjs/swagger';
import { CompanyRole, UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { CompanyRoleGuard } from '../../common/guards/company-role.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CompanyRoles } from '../../common/decorators/company-roles.decorator';
import { CompaniesService } from './companies.service';
import { InitiateTransferDto } from './dto/initiate-transfer.dto';
import { UpdateProofSlaSettingsDto } from './dto/proof-sla-settings.dto';
import { CompanyStatsQueryDto } from './dto/company-stats-query.dto';
import { SetSpendingLimitDto } from './dto/spending-limit.dto';
import { CreateCompanyReviewDto } from './dto/create-company-review.dto';
import { UpdateCompanyReviewDto } from './dto/update-company-review.dto';
import { ReplyCompanyReviewDto } from './dto/reply-company-review.dto';
import { HideCompanyReviewDto } from './dto/hide-company-review.dto';
import { CompanyReviewsQueryDto } from './dto/company-reviews-query.dto';

@ApiTags('companies')
@Controller('companies')
export class CompaniesController {
  constructor(private readonly companiesService: CompaniesService) {}

  // ── Issue #377: proof review SLA ──────────────────────────────────────────

  @Get('me/proof-sla')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.COMPANY)
  @ApiOperation({ summary: 'Get the proof review SLA settings for your company (#377)' })
  @ApiResponse({ status: 200, description: '{ proofSlaDays, proofSlaAction }' })
  getProofSla(@Request() req: any) {
    return this.companiesService.getProofSlaSettings(req.user.id);
  }

  @Put('me/proof-sla')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, CompanyRoleGuard)
  @Roles(UserRole.COMPANY)
  @CompanyRoles(CompanyRole.OWNER)
  @ApiOperation({
    summary: 'Update the proof review SLA (#377)',
    description:
      'proofSlaDays (default 7) is how long the company has to review submitted proof. Reminders go out at 50% ' +
      'and 90% of the window; on expiry proofSlaAction runs: AUTO_APPROVE releases the payment, ' +
      'ESCALATE_TO_ADMIN notifies admins.',
  })
  @ApiResponse({ status: 200, description: 'Updated settings' })
  @ApiResponse({ status: 403, description: 'Caller is not the company OWNER' })
  updateProofSla(@Request() req: any, @Body() dto: UpdateProofSlaSettingsDto) {
    return this.companiesService.updateProofSlaSettings(req.user.id, dto);
  }

  // ── Issue #360 ────────────────────────────────────────────────────────────

  @Post('transfer-ownership')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, CompanyRoleGuard)
  @Roles(UserRole.COMPANY)
  @CompanyRoles(CompanyRole.OWNER)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Initiate a company ownership transfer to an existing member (#360)',
    description:
      'Only the current OWNER can call this. The nominated member receives a pending ' +
      'transfer that expires in 7 days. They must accept via POST /companies/transfer-ownership/accept.',
  })
  @ApiResponse({
    status: 200,
    description: 'Transfer initiated — awaiting acceptance by the new owner',
    schema: {
      properties: {
        transferId: { type: 'string' },
        newOwnerId: { type: 'string' },
        expiresAt: { type: 'string', format: 'date-time' },
        message: { type: 'string' },
      },
    },
  })
  @ApiResponse({ status: 400, description: 'New owner is not a member or same as current owner' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Caller is not the company OWNER' })
  initiateTransfer(@Request() req: any, @Body() dto: InitiateTransferDto) {
    return this.companiesService.initiateTransfer(req.user.id, dto.newOwnerId);
  }

  @Post('transfer-ownership/accept')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.COMPANY)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Accept a pending company ownership transfer (#360)',
    description:
      'The nominated member accepts the transfer. Old owner becomes a MEMBER. ' +
      'Action is recorded in the audit log.',
  })
  @ApiResponse({
    status: 200,
    description: 'Transfer accepted — caller is now the company OWNER',
    schema: {
      properties: {
        message: { type: 'string' },
        companyId: { type: 'string' },
        previousOwnerId: { type: 'string' },
        newOwnerId: { type: 'string' },
      },
    },
  })
  @ApiResponse({ status: 400, description: 'Transfer expired' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'No pending transfer found for caller' })
  acceptTransfer(@Request() req: any) {
    return this.companiesService.acceptTransfer(req.user.id);
  }

  @Delete('transfer-ownership')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, CompanyRoleGuard)
  @Roles(UserRole.COMPANY)
  @CompanyRoles(CompanyRole.OWNER)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Cancel a pending ownership transfer (#360)',
    description: 'Only the owner who initiated the transfer can cancel it.',
  })
  @ApiResponse({ status: 200, description: 'Transfer cancelled' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Caller is not the company OWNER' })
  @ApiResponse({ status: 404, description: 'No pending transfer to cancel' })
  cancelTransfer(@Request() req: any) {
    return this.companiesService.cancelTransfer(req.user.id);
  }

  @Get('transfer-ownership')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, CompanyRoleGuard)
  @Roles(UserRole.COMPANY)
  @CompanyRoles(CompanyRole.OWNER)
  @ApiOperation({
    summary: 'Get pending ownership transfer for the caller\'s company (#360)',
  })
  @ApiResponse({ status: 200, description: 'Transfer status returned' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Caller is not the company OWNER' })
  getPendingTransfer(@Request() req: any) {
    return this.companiesService.getPendingTransfer(req.user.id);
  }

  // ── Issue #374: Company engagement stats ─────────────────────────────────

  @Get('me/engagement-stats')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.COMPANY)
  @ApiOperation({ 
    summary: 'Get engagement statistics for your company (#374)',
    description: 'Returns counts by status, total escrowed, total released, and average time to placement. Optional date range filters.'
  })
  @ApiQuery({ name: 'dateFrom', required: false, description: 'Filter engagements from this date (ISO 8601)' })
  @ApiQuery({ name: 'dateTo', required: false, description: 'Filter engagements to this date (ISO 8601)' })
  @ApiResponse({ status: 200, description: 'Engagement statistics' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  getEngagementStats(@Request() req: any, @Query() query: CompanyStatsQueryDto) {
    return this.companiesService.getEngagementStats(req.user.id, query.dateFrom, query.dateTo);
  }

  // ── Issue #479: per-member spending limits ────────────────────────────────

  @Patch('members/:memberId/spending-limit')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, CompanyRoleGuard)
  @Roles(UserRole.COMPANY)
  @CompanyRoles(CompanyRole.OWNER)
  @ApiOperation({ summary: 'Set or clear the spending limit for a company member (#479)' })
  @ApiResponse({ status: 200, description: 'Spending limit updated' })
  @ApiResponse({ status: 403, description: 'Limit would be exceeded or caller is not OWNER' })
  @ApiResponse({ status: 404, description: 'Member not found' })
  setMemberSpendingLimit(
    @Request() req: any,
    @Param('memberId') memberId: string,
    @Body() dto: SetSpendingLimitDto,
  ) {
    return this.companiesService.setMemberSpendingLimit(req.user.id, memberId, dto);
  }

  // ── Issue #616: recruiter reviews of companies ────────────────────────────

  @Get(':id/reviews')
  @ApiOperation({
    summary: 'List public reviews for a company (#616)',
    description:
      'Returns paginated, non-hidden reviews for the company together with the average rating.',
  })
  @ApiQuery({ name: 'page', required: false, description: 'Page number (default 1)' })
  @ApiQuery({ name: 'limit', required: false, description: 'Items per page (default 20)' })
  @ApiResponse({
    status: 200,
    description: 'Paginated reviews with averageRating',
    schema: {
      properties: {
        items: { type: 'array', items: { type: 'object' } },
        total: { type: 'number' },
        page: { type: 'number' },
        limit: { type: 'number' },
        averageRating: { type: 'number', nullable: true },
        reviewCount: { type: 'number' },
      },
    },
  })
  @ApiResponse({ status: 404, description: 'Company not found' })
  getCompanyReviews(
    @Param('id') id: string,
    @Query() query: CompanyReviewsQueryDto,
  ) {
    return this.companiesService.getCompanyReviews(id, query);
  }

  @Post(':id/reviews')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.RECRUITER)
  @ApiOperation({
    summary: 'Submit a review for a company (#616)',
    description:
      'A recruiter may review a company once per COMPLETED engagement. Reviews are ' +
      'editable for 14 days after submission.',
  })
  @ApiResponse({ status: 201, description: 'Review created' })
  @ApiResponse({ status: 400, description: 'Engagement is not COMPLETED' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Caller is not a participant of the engagement' })
  @ApiResponse({ status: 404, description: 'Company or engagement not found' })
  @ApiResponse({ status: 409, description: 'Engagement has already been reviewed' })
  createCompanyReview(
    @Request() req: any,
    @Param('id') id: string,
    @Body() dto: CreateCompanyReviewDto,
  ) {
    return this.companiesService.createCompanyReview(req.user.id, id, dto);
  }

  @Patch(':id/reviews/:reviewId')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.RECRUITER)
  @ApiOperation({
    summary: 'Edit your company review (#616)',
    description: 'Reviews can only be edited by their author within 14 days of submission.',
  })
  @ApiResponse({ status: 200, description: 'Review updated' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not the author or the 14-day edit window has passed' })
  @ApiResponse({ status: 404, description: 'Review not found' })
  updateCompanyReview(
    @Request() req: any,
    @Param('id') id: string,
    @Param('reviewId') reviewId: string,
    @Body() dto: UpdateCompanyReviewDto,
  ) {
    return this.companiesService.updateCompanyReview(req.user.id, id, reviewId, dto);
  }

  @Post(':id/reviews/:reviewId/reply')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.COMPANY)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Post a public reply to a review (#616)',
    description: 'Only the reviewed company may reply, and only once per review.',
  })
  @ApiResponse({ status: 200, description: 'Reply posted' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Caller does not belong to the reviewed company' })
  @ApiResponse({ status: 404, description: 'Review not found' })
  @ApiResponse({ status: 409, description: 'Review already has a reply' })
  replyToCompanyReview(
    @Request() req: any,
    @Param('id') id: string,
    @Param('reviewId') reviewId: string,
    @Body() dto: ReplyCompanyReviewDto,
  ) {
    return this.companiesService.replyToCompanyReview(req.user.id, id, reviewId, dto);
  }

  @Patch(':id/reviews/:reviewId/hide')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary: 'Hide an abusive company review (#616)',
    description: 'Admins can hide a review; hidden reviews are excluded from public listings and averages.',
  })
  @ApiResponse({ status: 200, description: 'Review hidden' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Caller is not an admin' })
  @ApiResponse({ status: 404, description: 'Review not found' })
  hideCompanyReview(
    @Request() req: any,
    @Param('id') id: string,
    @Param('reviewId') reviewId: string,
    @Body() dto: HideCompanyReviewDto,
  ) {
    return this.companiesService.hideCompanyReview(req.user.id, id, reviewId, dto);
  }
}
