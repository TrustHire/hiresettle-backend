import {
  Controller, Get, Post, Body, Param,
  Query, UseGuards, HttpCode, HttpStatus,
  Patch, Put, UseInterceptors,
  UploadedFile, Delete,
} from '@nestjs/common';
import {
  ApiTags, ApiOperation, ApiResponse,
  ApiBearerAuth, ApiQuery, ApiParam, ApiSecurity,
  ApiConsumes, ApiBody,
} from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { IdempotencyInterceptor } from '../../common/interceptors/idempotency.interceptor';
import { Idempotent } from '../../common/decorators/idempotent.decorator';
import { User, UserRole } from '@prisma/client';
import { Throttle } from '@nestjs/throttler';
import { EngagementsService } from './engagements.service';
import { CreateEngagementDto } from './dto/create-engagement.dto';
import { UpdateEngagementStatusDto } from './dto/update-engagement-status.dto';
import { UpdateEngagementTagsDto } from './dto/update-engagement-tags.dto';
import { AuditLogService } from './audit-log.service';
import { AuditLogEntryDto } from './dto/audit-log-response.dto';
import { JwtOrApiKeyGuard } from '../../common/guards/jwt-or-api-key.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { ApiKeyScopesGuard } from '../../common/guards/api-key-scopes.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequireScopes, ApiKeyScope } from '../../common/decorators/api-key-scopes.decorator';
import { UserJwtSubThrottlerGuard } from '../../common/guards/user-jwt-sub-throttler.guard';
import { AdminUsersService } from '../admin/admin-users.service';
import { CancelEngagementDto } from './dto/cancel-engagement.dto';
import { RequestReplacementDto } from './dto/request-replacement.dto';
import { CreateEngagementNoteDto } from './dto/create-engagement-note.dto';
import { SavedFiltersService } from './saved-filters.service';
import { CreateSavedFilterDto } from './dto/create-saved-filter.dto';
import { ActivityFeedService } from './activity-feed.service';
import { EngagementActivityQueryDto } from './dto/engagement-activity-query.dto';
import { CreateCommentDto } from './dto/create-comment.dto';
import { UpdateCommentDto } from './dto/update-comment.dto';
import { AddWatcherDto } from './dto/add-watcher.dto';
import { UpdateCandidateDetailsDto } from './dto/update-candidate-details.dto';
import { RequestAttachmentUploadDto } from './dto/request-attachment-upload.dto';
import { ConfirmAttachmentUploadDto } from './dto/confirm-attachment-upload.dto';
import { EngagementAttachmentsService } from './engagement-attachments.service';
import { BulkArchiveDto } from './dto/bulk-archive.dto';
import { UpdateEngagementSettingsDto } from './dto/update-engagement-settings.dto';

@ApiTags('engagements')
@ApiBearerAuth()
@ApiSecurity('api-key')
@UseGuards(UserJwtSubThrottlerGuard)
@UseGuards(JwtOrApiKeyGuard)
@UseGuards(ApiKeyScopesGuard)
@Throttle({ default: { limit: 100, ttl: 60 } })
@Controller('engagements')
export class EngagementsController {
  constructor(
    private readonly engagementsService: EngagementsService,
    private readonly adminUsersService: AdminUsersService,
    private readonly auditLogService: AuditLogService,
    private readonly savedFiltersService: SavedFiltersService,
    private readonly activityFeed: ActivityFeedService,
    private readonly attachments: EngagementAttachmentsService,
    private readonly surveyService: EngagementSurveyService,
  ) {}

  @Post()
  @UseGuards(RolesGuard)
  @Roles(UserRole.COMPANY)
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.CREATED)
  @Idempotent()
  @UseInterceptors(IdempotencyInterceptor)
  @ApiOperation({ summary: 'Create engagement with on-chain escrow (COMPANY only)' })
  @ApiResponse({ status: 201, description: 'Engagement created successfully' })
  @ApiResponse({ status: 400, description: 'Invalid request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 422, description: 'Validation failed' })
  create(
    @CurrentUser() user: User,
    @Body() dto: CreateEngagementDto,
  ) {
    return this.engagementsService.create(user, dto);
  }

  /**
   * POST /api/v1/engagements/preview
   * Cost breakdown (platform fee + Stellar network fees) without creating anything (#375).
   */
  @Post('preview')
  @UseGuards(RolesGuard)
  @Roles(UserRole.COMPANY)
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_READ)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Preview the full cost of an engagement before creating it (COMPANY only)' })
  @ApiResponse({ status: 200, description: 'Cost breakdown per milestone, platform fee and network fees' })
  @ApiResponse({ status: 400, description: 'Invalid request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 422, description: 'Validation failed' })
  preview(
    @CurrentUser() user: User,
    @Body() dto: CreateEngagementDto,
  ) {
    return this.engagementsService.preview(user, dto);
  }

  /**
   * GET /api/v1/engagements
   * List with optional filters: search, status (single/multi), date range, pagination.
   */
  @Get()
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_READ)
  @ApiOperation({ summary: 'List engagements with flexible filters and pagination' })
  @ApiQuery({ name: 'companyAddress', required: false, description: 'Filter by company Stellar address' })
  @ApiQuery({ name: 'recruiterAddress', required: false, description: 'Filter by recruiter Stellar address' })
  @ApiQuery({ name: 'status', required: false, description: 'Single value or comma-separated (e.g., ACTIVE,COMPLETED)' })
  @ApiQuery({ name: 'search', required: false, description: 'Case-insensitive partial match on jobTitle' })
  @ApiQuery({ name: 'createdFrom', required: false, description: 'ISO date string (e.g., 2026-01-01)' })
  @ApiQuery({ name: 'createdTo', required: false, description: 'ISO date string (e.g., 2026-12-31)' })
  @ApiQuery({ name: 'tags', required: false, description: 'Comma-separated tags; returns engagements that have ALL listed tags' })
  @ApiQuery({ name: 'costCenterId', required: false, description: 'Filter by department cost center ID (#547)' })
  @ApiQuery({ name: 'page', required: false, type: Number, description: 'Page number' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Items per page' })
  @ApiQuery({ name: 'cursor', required: false, type: String, description: 'ID of the last engagement from the previous page' })
  @ApiQuery({ name: 'sortBy', required: false, enum: ['createdAt', 'amount', 'status'], description: 'Field to sort by (default: createdAt)' })
  @ApiQuery({ name: 'sortOrder', required: false, enum: ['asc', 'desc'], description: 'Sort direction (default: desc)' })
  @ApiQuery({ name: 'includeArchived', required: false, type: Boolean, description: 'Include archived engagements (default: false)' })
  @ApiQuery({ name: 'overdue', required: false, type: Boolean, description: 'true → only open engagements past their targetStartDate' })
  @ApiResponse({ status: 200, description: 'Engagements list retrieved' })
  @ApiResponse({ status: 400, description: 'Invalid sortBy or sortOrder value' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  findAll(
    @Query('companyAddress') companyAddress?: string,
    @Query('recruiterAddress') recruiterAddress?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('createdFrom') createdFrom?: string,
    @Query('createdTo') createdTo?: string,
    @Query('tags') tags?: string,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('cursor') cursor?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
    @Query('includeArchived') includeArchived?: boolean,
    @Query('overdue') overdue?: string,
    @Query('costCenterId') costCenterId?: string,
  ) {
    return this.engagementsService.findAll({
      companyAddress,
      recruiterAddress,
      status,
      search,
      createdFrom,
      createdTo,
      tags,
      page,
      limit,
      cursor,
      sortBy,
      sortOrder,
      includeArchived,
      overdue,
      costCenterId,
    });
  }

  /**
   * GET /api/v1/engagements/:id
   * Full detail — milestones, events, retention schedule.
   */
  @Get(':id')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_READ)
  @ApiOperation({ summary: 'Get full engagement details' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: 'Engagement retrieved' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  async findOne(@Param('id') id: string, @CurrentUser() user: any) {
    return this.engagementsService.findOne(id, user.id);
  }

  // ----------------------------------------------------------
  // PUBLIC LISTING Q&A (#622)
  // ----------------------------------------------------------

  /**
   * POST /api/v1/engagements/:id/questions
   * Ask a question on a public listing (RECRUITER only).
   * The asker is anonymous to other recruiters.
   */
  @Post(':id/questions')
  @UseGuards(RolesGuard)
  @Roles(UserRole.RECRUITER)
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Ask a question on a public listing (RECRUITER only) (#622)' })
  @ApiParam({ name: 'id', description: 'Listing ID' })
  @ApiResponse({ status: 201, description: 'Question created' })
  @ApiResponse({ status: 400, description: 'Validation failed' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Listing not found' })
  @ApiResponse({ status: 410, description: 'Listing has expired' })
  askListingQuestion(
    @Param('id') id: string,
    @Body() dto: CreateListingQuestionDto,
    @CurrentUser() user: User,
  ) {
    return this.engagementsService.askListingQuestion(id, user, dto);
  }

  /**
   * POST /api/v1/engagements/:id/questions/:qid/answer
   * Answer a question on a public listing (COMPANY only).
   * Notifies the asker that their question was answered.
   */
  @Post(':id/questions/:qid/answer')
  @UseGuards(RolesGuard)
  @Roles(UserRole.COMPANY)
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Answer a question on a public listing (COMPANY only) (#622)' })
  @ApiParam({ name: 'id', description: 'Listing ID' })
  @ApiParam({ name: 'qid', description: 'Question ID' })
  @ApiResponse({ status: 200, description: 'Question answered' })
  @ApiResponse({ status: 400, description: 'Validation failed' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Listing or question not found' })
  answerListingQuestion(
    @Param('id') id: string,
    @Param('qid') qid: string,
    @Body() dto: AnswerListingQuestionDto,
    @CurrentUser() user: User,
  ) {
    return this.engagementsService.answerListingQuestion(id, qid, user, dto);
  }

  /**
   * POST /api/v1/engagements/:id/questions/:qid/hide
   * Hide a question from public listing views (COMPANY only).
   */
  @Post(':id/questions/:qid/hide')
  @UseGuards(RolesGuard)
  @Roles(UserRole.COMPANY)
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Hide a question on a public listing (COMPANY only) (#622)' })
  @ApiParam({ name: 'id', description: 'Listing ID' })
  @ApiParam({ name: 'qid', description: 'Question ID' })
  @ApiResponse({ status: 200, description: 'Question hidden' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Listing or question not found' })
  hideListingQuestion(
    @Param('id') id: string,
    @Param('qid') qid: string,
    @CurrentUser() user: User,
  ) {
    return this.engagementsService.hideListingQuestion(id, qid, user);
  }

  // ----------------------------------------------------------
  // LISTING EXPIRY & REPOST (#623)
  // ----------------------------------------------------------

  /**
   * POST /api/v1/engagements/:id/repost
   * Reopen an expired listing with a new expiry (COMPANY only).
   */
  @Post(':id/repost')
  @UseGuards(RolesGuard)
  @Roles(UserRole.COMPANY)
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Repost an expired listing with a new expiry (COMPANY only) (#623)' })
  @ApiParam({ name: 'id', description: 'Listing ID' })
  @ApiResponse({ status: 200, description: 'Listing reposted with a new expiry' })
  @ApiResponse({ status: 400, description: 'Validation failed' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Listing not found' })
  @ApiResponse({ status: 409, description: 'Listing is not expired' })
  repostListing(
    @Param('id') id: string,
    @Body() dto: RepostListingDto,
    @CurrentUser() user: User,
  ) {
    return this.engagementsService.repostListing(id, user, dto);
  }

  @Get(':id/summary')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_READ)
  @ApiOperation({ summary: 'Get aggregated engagement summary' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: 'Engagement summary retrieved' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  async getEngagementSummary(@Param('id') id: string, @CurrentUser() user: any) {
    return this.engagementsService.getSummary(id, user.id);
  }

  /**
   * GET /api/v1/engagements/:id/audit-log
   * Returns the full status transition history for an engagement.
   */
  @Get(':id/audit-log')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_READ)
  @ApiOperation({ summary: 'Get engagement audit log' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: 'Audit log retrieved' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  getAuditLog(
    @Param('id') engagementId: string,
    @CurrentUser() user: { id: string; role: string },
  ): Promise<AuditLogEntryDto[]> {
    return this.auditLogService.findByEngagement(engagementId, user.id, user.role);
  }

  /**
   * GET /api/v1/engagements/:id/activity
   * Merged timeline: status changes, notes, milestone audit entries, proof
   * versions, partial releases and milestone comments (#379).
   */
  @Get(':id/activity')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_READ)
  @ApiOperation({ summary: 'Engagement activity feed, newest first (participants only)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: '{ items, nextCursor }' })
  @ApiResponse({ status: 403, description: 'Not a participant of this engagement' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  getActivity(
    @Param('id') id: string,
    @Query() query: EngagementActivityQueryDto,
    @CurrentUser() user: any,
  ) {
    return this.activityFeed.getActivity(id, user, query);
  }

  /**
   * POST /api/v1/engagements/:id/notes
   * Add an internal note to an engagement (participants only).
   */
  @Post(':id/notes')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Add an internal note to an engagement (participants only)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 201, description: 'Note created' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a participant of this engagement' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  createNote(
    @Param('id') id: string,
    @Body() dto: CreateEngagementNoteDto,
    @CurrentUser() user: any,
  ) {
    return this.engagementsService.createNote(id, user, dto.body);
  }

  /**
   * GET /api/v1/engagements/:id/notes
   * List internal notes on an engagement (participants only).
   */
  @Get(':id/notes')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_READ)
  @ApiOperation({ summary: 'List internal notes on an engagement (participants only)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: 'Notes retrieved' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a participant of this engagement' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  getNotes(
    @Param('id') id: string,
    @CurrentUser() user: any,
  ) {
    return this.engagementsService.findNotes(id, user);
  }

  /**
   * POST /api/v1/engagements/:id/comments
   * Add a comment visible to both company and recruiter (#368).
   */
  @Post(':id/comments')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Add a comment visible to both sides (participants only) (#368)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 201, description: 'Comment created' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a participant of this engagement' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  createComment(
    @Param('id') id: string,
    @Body() dto: CreateCommentDto,
    @CurrentUser() user: any,
  ) {
    return this.engagementsService.createComment(id, user, dto.body);
  }

  /**
   * GET /api/v1/engagements/:id/comments
   * List comments on an engagement (participants only).
   */
  @Get(':id/comments')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_READ)
  @ApiOperation({ summary: 'List comments on an engagement (participants only) (#368)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: 'Comments retrieved' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a participant of this engagement' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  getComments(
    @Param('id') id: string,
    @CurrentUser() user: any,
  ) {
    return this.engagementsService.listComments(id, user);
  }

  /**
   * PATCH /api/v1/engagements/:engagementId/comments/:commentId
   * Edit a comment within 15 minutes of creation.
   */
  @Patch(':engagementId/comments/:commentId')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Edit a comment within 15 minutes (author only) (#368)' })
  @ApiParam({ name: 'engagementId', description: 'Engagement ID' })
  @ApiParam({ name: 'commentId', description: 'Comment ID' })
  @ApiResponse({ status: 200, description: 'Comment updated' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Can only edit own comments within 15 minutes' })
  @ApiResponse({ status: 404, description: 'Comment not found' })
  updateComment(
    @Param('commentId') commentId: string,
    @Body() dto: UpdateCommentDto,
    @CurrentUser() user: any,
  ) {
    return this.engagementsService.updateComment(commentId, user, dto.body);
  }

  /**
   * POST /api/v1/engagements/:id/watch
   * Add a company member as a watcher for this engagement (#369).
   */
  @Post(':id/watch')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Add a watcher to this engagement (participants only) (#369)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 201, description: 'Watcher added' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not authorized to add watchers' })
  @ApiResponse({ status: 404, description: 'Engagement or user not found' })
  @ApiResponse({ status: 409, description: 'User is already watching' })
  addWatcher(
    @Param('id') id: string,
    @Body() dto: AddWatcherDto,
    @CurrentUser() user: any,
  ) {
    return this.engagementsService.addWatcher(id, user, dto.userId);
  }

  /**
   * DELETE /api/v1/engagements/:id/watch/:userId
   * Remove a watcher from this engagement (#369).
   */
  @Delete(':id/watch/:userId')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remove a watcher from this engagement (#369)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiParam({ name: 'userId', description: 'User ID of the watcher to remove' })
  @ApiResponse({ status: 200, description: 'Watcher removed' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not authorized to remove watchers' })
  @ApiResponse({ status: 404, description: 'Watcher not found' })
  removeWatcher(
    @Param('id') id: string,
    @Param('userId') userId: string,
    @CurrentUser() user: any,
  ) {
    return this.engagementsService.removeWatcher(id, user, userId);
  }

  /**
   * GET /api/v1/engagements/:id/watchers
   * List watchers for this engagement (#369).
   */
  @Get(':id/watchers')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_READ)
  @ApiOperation({ summary: 'List watchers for this engagement (participants only) (#369)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: 'Watchers retrieved' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a participant' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  getWatchers(
    @Param('id') id: string,
    @CurrentUser() user: any,
  ) {
    return this.engagementsService.listWatchers(id, user);
  }

  /**
   * PUT /api/v1/engagements/:id/candidate-details
   * Update placed candidate details (PII) (#368).
   */
  @Put(':id/candidate-details')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update placed candidate details (participants only) (#368)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: 'Candidate details updated' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a participant' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  updateCandidateDetails(
    @Param('id') id: string,
    @Body() dto: UpdateCandidateDetailsDto,
    @CurrentUser() user: any,
  ) {
    return this.engagementsService.updateCandidateDetails(id, user, dto);
  }

  /**
   * GET /api/v1/engagements/:id/candidate-details
   * Get placed candidate details (participants only) (#368).
   */
  @Get(':id/candidate-details')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_READ)
  @ApiOperation({ summary: 'Get placed candidate details (participants only) (#368)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: 'Candidate details retrieved' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a participant' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  getCandidateDetails(
    @Param('id') id: string,
    @CurrentUser() user: any,
  ) {
    return this.engagementsService.getCandidateDetails(id, user);
  }

  /**
   * POST /api/v1/engagements/:id/sync
   * Force re-read the engagement from the Stellar chain.
   */
  @Post(':id/sync')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Force sync engagement status from Stellar chain' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: 'Engagement synced successfully' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  sync(@Param('id') id: string) {
    return this.engagementsService.syncFromChain(id);
  }

  @Post(':id/recuse-arbiter')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ARBITER)
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Recuse yourself as arbiter from an engagement (ARBITER only)' })
  recuseArbiter(
    @Param('id') id: string,
    @CurrentUser() user: any,
  ) {
    return this.engagementsService.recuseArbiter(id, user.id, user.role);
  }

  @Post('bulk-archive')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Archive up to 100 terminal-state engagements in one request' })
  @ApiResponse({ status: 200, description: 'Per-ID results with counts' })
  @ApiResponse({ status: 400, description: 'Validation failed' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  bulkArchive(
    @Body() dto: BulkArchiveDto,
    @CurrentUser() user: User,
  ) {
    return this.engagementsService.bulkArchive(user.id, dto.ids);
  }

  @Post(':id/archive')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Archive an engagement so it is excluded from default list views' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: 'Engagement archived' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  @ApiResponse({ status: 409, description: 'Engagement is already archived' })
  archive(@Param('id') id: string) {
    return this.engagementsService.archive(id);
  }

  @Post(':id/restore')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Restore an archived engagement back into default list views' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: 'Engagement restored' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  @ApiResponse({ status: 409, description: 'Engagement is not archived' })
  restore(@Param('id') id: string) {
    return this.engagementsService.restore(id);
  }

  @Get('arbiters')
  @UseGuards(RolesGuard)
  @Roles(UserRole.COMPANY, UserRole.ADMIN)
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_READ)
  @ApiOperation({ summary: 'List all active arbiters (COMPANY and ADMIN only)' })
  listArbiters() {
    return this.adminUsersService.listArbiters();
  }

  @Patch(':id/status')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @ApiOperation({ summary: 'Admin override: Force update engagement status' })
  updateEngagementStatus(
    @Param('id') id: string,
    @Body() dto: UpdateEngagementStatusDto,
    @CurrentUser('id') adminId: string,
  ) {
    return this.engagementsService.updateEngagementStatusByAdmin(id, dto.status, dto.reason, adminId);
  }

  // ----------------------------------------------------------
  // ENGAGEMENT SETTINGS (#473, #569)
  // ----------------------------------------------------------

  /**
   * PATCH /api/v1/engagements/:id/settings
   * Update engagement-level flags: sequentialMilestones (#473) and confidential (#569).
   */
  @Patch(':id/settings')
  @UseGuards(RolesGuard)
  @Roles(UserRole.COMPANY)
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update engagement settings (sequentialMilestones, confidential) (COMPANY only)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: 'Engagement settings updated' })
  @ApiResponse({ status: 400, description: 'Validation failed' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  updateSettings(
    @Param('id') id: string,
    @Body() dto: UpdateEngagementSettingsDto,
    @CurrentUser() user: User,
  ) {
    return this.engagementsService.updateSettings(id, user, dto);
  }

  // ----------------------------------------------------------
  // CONFIDENTIAL MODE / NDA (#569)
  // ----------------------------------------------------------

  /**
   * POST /api/v1/engagements/:id/nda/accept
   * Invited recruiter accepts the NDA; records acceptance timestamp and
   * returns the engagement with the company identity unmasked.
   */
  @Post(':id/nda/accept')
  @UseGuards(RolesGuard)
  @Roles(UserRole.RECRUITER)
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Accept the NDA for a confidential engagement (invited recruiter only) (#569)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: 'NDA accepted; engagement returned with company identity revealed' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Only the invited recruiter may accept the NDA' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  @ApiResponse({ status: 409, description: 'Engagement is not confidential' })
  acceptNda(
    @Param('id') id: string,
    @CurrentUser() user: User,
  ) {
    return this.engagementsService.acceptNda(id, user);
  }

  // ----------------------------------------------------------
  // TAGS (#252)
  // ----------------------------------------------------------

  /**
   * PUT /api/v1/engagements/:id/tags
   * Replace the full tag set on an engagement.
   */
  @Put(':id/tags')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Replace tags on an engagement (#252)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: 'Tags updated' })
  @ApiResponse({ status: 400, description: 'Validation failed' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  updateTags(
    @Param('id') id: string,
    @Body() dto: UpdateEngagementTagsDto,
  ) {
    return this.engagementsService.updateTags(id, dto.tags);
  }

  // ----------------------------------------------------------
  // CSV BULK IMPORT (#254)
  // ----------------------------------------------------------

  /**
   * POST /api/v1/engagements/import
   * Accept a multipart CSV file and create engagements in bulk.
   */
  @Post('import')
  @UseGuards(RolesGuard)
  @Roles(UserRole.COMPANY)
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor('file'))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    description: 'CSV file — one engagement per row. Required columns: engagementId, companyAddress, recruiterAddress, arbiterAddress, tokenAddress, totalAmount, jobTitle. Optional: jobDescription, salaryRange, location, tags (pipe-separated).',
    schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' } } },
  })
  @ApiOperation({ summary: 'Bulk-import engagements from a CSV file (COMPANY only) (#254)' })
  @ApiResponse({ status: 200, description: 'Import complete — returns success/failure counts and per-row errors' })
  @ApiResponse({ status: 400, description: 'No file provided or file is empty' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  importCsv(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: User,
  ) {
    return this.engagementsService.importFromCsv(user, file);
  }

  // ----------------------------------------------------------
  // JD ATTACHMENTS (#467)
  // ----------------------------------------------------------

  /**
   * POST /api/v1/engagements/:id/attachments/upload-url
   * Step 1 — returns a presigned S3 PUT URL for direct upload.
   * Restricted to PDF and DOCX; declared size must be ≤ 10 MB.
   */
  @Post(':id/attachments/upload-url')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get a presigned upload URL for a JD/attachment file (participants only)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: '{ uploadUrl, key, expiresIn }' })
  @ApiResponse({ status: 400, description: 'Disallowed MIME type or file too large' })
  @ApiResponse({ status: 403, description: 'Not a participant' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  requestAttachmentUploadUrl(
    @Param('id') id: string,
    @Body() dto: RequestAttachmentUploadDto,
    @CurrentUser() user: User,
  ) {
    return this.attachments.requestUploadUrl(id, user, dto);
  }

  /**
   * POST /api/v1/engagements/:id/attachments/confirm-upload
   * Step 2 — confirm the file has been PUT to S3.
   * Server verifies Content-Type and size, then persists attachment metadata.
   */
  @Post(':id/attachments/confirm-upload')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Confirm a direct-to-S3 attachment upload (participants only)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 201, description: 'Attachment metadata persisted' })
  @ApiResponse({ status: 400, description: 'Disallowed Content-Type or file exceeds 10 MB' })
  @ApiResponse({ status: 403, description: 'Not a participant' })
  @ApiResponse({ status: 404, description: 'Engagement or S3 object not found' })
  confirmAttachmentUpload(
    @Param('id') id: string,
    @Body() dto: ConfirmAttachmentUploadDto,
    @CurrentUser() user: User,
  ) {
    return this.attachments.confirmUpload(id, user, dto.key);
  }

  /**
   * GET /api/v1/engagements/:id/attachments
   * List all attachments on an engagement (participants only).
   */
  @Get(':id/attachments')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_READ)
  @ApiOperation({ summary: 'List attachments on an engagement (participants only)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 200, description: 'Attachment list' })
  @ApiResponse({ status: 403, description: 'Not a participant' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  listAttachments(
    @Param('id') id: string,
    @CurrentUser() user: User,
  ) {
    return this.attachments.list(id, user);
  }

  // ----------------------------------------------------------
  // POST-ENGAGEMENT SATISFACTION SURVEY (#617)
  // ----------------------------------------------------------

  /**
   * POST /api/v1/engagements/:id/survey
   * Submit an NPS-style satisfaction score (0-10) with an optional comment.
   * Only the company or recruiter party may respond, once per engagement.
   * Answers are never exposed to the counterparty.
   */
  @Post(':id/survey')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Submit post-engagement satisfaction survey (engagement parties only) (#617)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiResponse({ status: 201, description: 'Survey response recorded' })
  @ApiResponse({ status: 400, description: 'Validation failed (score must be an integer 0-10)' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a party to this engagement' })
  @ApiResponse({ status: 404, description: 'Engagement not found' })
  @ApiResponse({ status: 409, description: 'Survey already submitted by this user for this engagement' })
  submitSurvey(
    @Param('id') id: string,
    @Body() dto: SubmitEngagementSurveyDto,
    @CurrentUser() user: User,
  ) {
    return this.surveyService.submit(id, user, dto);
  }

  /**
   * GET /api/v1/engagements/:id/attachments/:attachmentId/download-url
   * Returns a short-lived presigned download URL (participants only).
   */
  @Get(':id/attachments/:attachmentId/download-url')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_READ)
  @ApiOperation({ summary: 'Get a short-lived download URL for an attachment (participants only)' })
  @ApiParam({ name: 'id', description: 'Engagement ID' })
  @ApiParam({ name: 'attachmentId', description: 'Attachment ID' })
  @ApiResponse({ status: 200, description: '{ url, expiresIn, fileName }' })
  @ApiResponse({ status: 403, description: 'Not a participant' })
  @ApiResponse({ status: 404, description: 'Attachment not found' })
  getAttachmentDownloadUrl(
    @Param('id') id: string,
    @Param('attachmentId') attachmentId: string,
    @CurrentUser() user: User,
  ) {
    return this.attachments.getDownloadUrl(id, attachmentId, user);
  }

  // ----------------------------------------------------------
  // SAVED FILTERS (#253)
  // ----------------------------------------------------------

  @Get('filters')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_READ)
  @ApiOperation({ summary: 'List saved filter presets (#253)' })
  @ApiResponse({ status: 200, description: 'Saved filters retrieved' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  listSavedFilters(@CurrentUser() user: User) {
    return this.savedFiltersService.findAll(user.id);
  }

  @Post('filters')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Save a named filter preset (#253)' })
  @ApiResponse({ status: 201, description: 'Saved filter created' })
  @ApiResponse({ status: 400, description: 'Validation failed' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 409, description: 'A preset with that name already exists' })
  createSavedFilter(
    @CurrentUser() user: User,
    @Body() dto: CreateSavedFilterDto,
  ) {
    return this.savedFiltersService.create(user.id, dto);
  }

  @Post('filters/:filterId/delete')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_WRITE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete a saved filter preset (#253)' })
  @ApiParam({ name: 'filterId', description: 'Saved filter ID' })
  @ApiResponse({ status: 200, description: 'Saved filter deleted' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Filter not found' })
  deleteSavedFilter(
    @Param('filterId') filterId: string,
    @CurrentUser() user: User,
  ) {
    return this.savedFiltersService.remove(user.id, filterId);
  }

  @Get('filters/:filterId/apply')
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_READ)
  @ApiOperation({ summary: 'Apply a saved filter preset and return matching engagements (#253)' })
  @ApiParam({ name: 'filterId', description: 'Saved filter ID' })
  @ApiResponse({ status: 200, description: 'Engagements matching the preset' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Filter not found' })
  async applySavedFilter(
    @Param('filterId') filterId: string,
    @CurrentUser() user: User,
  ) {
    const preset = await this.savedFiltersService.findOne(user.id, filterId);
    return this.engagementsService.findAll(preset.filters as any);
  }

  // ----------------------------------------------------------
  // ADMIN: NPS OVER TIME (#617)
  // ----------------------------------------------------------

  /**
   * GET /api/v1/engagements/surveys/nps
   * Admin-only NPS over time, bucketed by period (promoters minus detractors).
   */
  @Get('surveys/nps')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  @RequireScopes(ApiKeyScope.ENGAGEMENTS_READ)
  @ApiOperation({ summary: 'Get NPS over time for post-engagement surveys (ADMIN only) (#617)' })
  @ApiQuery({ name: 'from', required: false, description: 'ISO date lower bound (inclusive)' })
  @ApiQuery({ name: 'to', required: false, description: 'ISO date upper bound (inclusive)' })
  @ApiQuery({ name: 'granularity', required: false, enum: ['day', 'week', 'month'], description: 'Bucket size (default: month)' })
  @ApiResponse({ status: 200, description: 'NPS time series with per-bucket promoter/passive/detractor counts' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  getNpsOverTime(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('granularity') granularity?: 'day' | 'week' | 'month',
  ) {
    return this.surveyService.getNpsOverTime({ from, to, granularity });
  }
}