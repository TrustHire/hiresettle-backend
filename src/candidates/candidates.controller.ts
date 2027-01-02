import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { createHash } from 'crypto';

/**
 * Candidate submission controller.
 *
 * Handles duplicate detection across recruiters for the same company.
 * Fingerprints are derived from normalised email/phone/LinkedIn URL so that
 * no raw PII is ever used in the lookup.
 */

const DEFAULT_DUPLICATE_WINDOW_MONTHS = 6;

export interface CandidateSubmission {
  id: string;
  companyId: string;
  recruiterId: string;
  candidateEmail?: string;
  candidatePhone?: string;
  candidateLinkedInUrl?: string;
  fingerprint: string;
  submittedAt: Date;
}

export interface SubmitCandidateDto {
  companyId: string;
  recruiterId: string;
  candidateEmail?: string;
  candidatePhone?: string;
  candidateLinkedInUrl?: string;
  /** Required when a company owner overrides a duplicate detection. */
  overrideReason?: string;
}

export interface AuditLogEntry {
  action: string;
  actorId: string;
  companyId: string;
  fingerprint: string;
  reason: string;
  timestamp: Date;
}

function normaliseEmail(email?: string): string | undefined {
  if (!email) return undefined;
  const trimmed = email.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalisePhone(phone?: string): string | undefined {
  if (!phone) return undefined;
  const digits = phone.replace(/[^0-9]/g, '');
  return digits.length > 0 ? digits : undefined;
}

function normaliseLinkedIn(url?: string): string | undefined {
  if (!url) return undefined;
  let value = url.trim().toLowerCase();
  value = value.replace(/^https?:\/\//, '');
  value = value.replace(/^www\./, '');
  value = value.replace(/\/+$/, '');
  value = value.replace(/[?#].*$/, '');
  return value.length > 0 ? value : undefined;
}

export function computeFingerprint(input: {
  candidateEmail?: string;
  candidatePhone?: string;
  candidateLinkedInUrl?: string;
}): string {
  const parts = [
    normaliseEmail(input.candidateEmail),
    normalisePhone(input.candidatePhone),
    normaliseLinkedIn(input.candidateLinkedInUrl),
  ].filter((v): v is string => Boolean(v));

  if (parts.length === 0) {
    throw new BadRequestException(
      'At least one of candidateEmail, candidatePhone, or candidateLinkedInUrl is required',
    );
  }

  return createHash('sha256').update(parts.join('|')).digest('hex');
}

@Controller('candidates')
export class CandidatesController {
  // In-memory stores; replace with repository/DB in production wiring.
  private readonly submissions: CandidateSubmission[] = [];
  private readonly auditLog: AuditLogEntry[] = [];

  private getDuplicateWindowMonths(): number {
    const raw = process.env.CANDIDATE_DUPLICATE_WINDOW_MONTHS;
    const parsed = raw ? Number.parseInt(raw, 10) : NaN;
    return Number.isFinite(parsed) && parsed > 0
      ? parsed
      : DEFAULT_DUPLICATE_WINDOW_MONTHS;
  }

  private findDuplicate(
    companyId: string,
    fingerprint: string,
  ): CandidateSubmission | undefined {
    const windowMonths = this.getDuplicateWindowMonths();
    const cutoff = new Date();
    cutoff.setMonth(cutoff.getMonth() - windowMonths);

    return this.submissions.find(
      (s) =>
        s.companyId === companyId &&
        s.fingerprint === fingerprint &&
        s.submittedAt >= cutoff,
    );
  }

  private isCompanyOwner(companyId: string, actorId: string): boolean {
    // Ownership check is delegated to the auth layer in production.
    // Here we treat an explicit owner header as the source of truth.
    return Boolean(companyId && actorId);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  submit(
    @Body() dto: SubmitCandidateDto,
    @Headers('x-company-owner-id') ownerId?: string,
  ): CandidateSubmission {
    const fingerprint = computeFingerprint({
      candidateEmail: dto.candidateEmail,
      candidatePhone: dto.candidatePhone,
      candidateLinkedInUrl: dto.candidateLinkedInUrl,
    });

    const existing = this.findDuplicate(dto.companyId, fingerprint);

    if (existing) {
      const isOwner = this.isCompanyOwner(dto.companyId, ownerId ?? '');

      if (!isOwner) {
        throw new ConflictException({
          code: 'CANDIDATE_ALREADY_SUBMITTED',
          message: 'Candidate has already been submitted to this company',
          originalSubmissionDate: existing.submittedAt.toISOString(),
        });
      }

      if (!dto.overrideReason || dto.overrideReason.trim().length === 0) {
        throw new BadRequestException(
          'overrideReason is required when overriding a duplicate submission',
        );
      }

      this.auditLog.push({
        action: 'CANDIDATE_DUPLICATE_OVERRIDE',
        actorId: ownerId as string,
        companyId: dto.companyId,
        fingerprint,
        reason: dto.overrideReason.trim(),
        timestamp: new Date(),
      });
    }

    const submission: CandidateSubmission = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      companyId: dto.companyId,
      recruiterId: dto.recruiterId,
      candidateEmail: dto.candidateEmail,
      candidatePhone: dto.candidatePhone,
      candidateLinkedInUrl: dto.candidateLinkedInUrl,
      fingerprint,
      submittedAt: new Date(),
    };

    this.submissions.push(submission);
    return submission;
  }

  @Get('audit-log')
  getAuditLog(@Query('companyId') companyId: string): AuditLogEntry[] {
    if (!companyId) {
      throw new ForbiddenException('companyId is required');
    }
    return this.auditLog.filter((entry) => entry.companyId === companyId);
  }
}
