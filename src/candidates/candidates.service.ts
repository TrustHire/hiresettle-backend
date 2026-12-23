import { createHash } from 'crypto';
import { ConflictException, ForbiddenException, Injectable } from '@nestjs/common';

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

export interface SubmitCandidateInput {
  companyId: string;
  recruiterId: string;
  candidateEmail?: string;
  candidatePhone?: string;
  candidateLinkedInUrl?: string;
  overrideReason?: string;
  isCompanyOwner?: boolean;
}

export interface AuditLogEntry {
  action: string;
  companyId: string;
  actorId: string;
  targetId: string;
  reason: string;
  createdAt: Date;
}

export interface CandidateSubmissionRepository {
  findByCompanyAndFingerprint(companyId: string, fingerprint: string): Promise<CandidateSubmission[]>;
  save(submission: CandidateSubmission): Promise<CandidateSubmission>;
}

export interface AuditLogRepository {
  append(entry: AuditLogEntry): Promise<void>;
}

export const DUPLICATE_WINDOW_MONTHS = 6;

export function normalizeEmail(email?: string): string | undefined {
  if (!email) return undefined;
  const trimmed = email.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizePhone(phone?: string): string | undefined {
  if (!phone) return undefined;
  const digits = phone.replace(/[^0-9]/g, '');
  return digits.length > 0 ? digits : undefined;
}

export function normalizeLinkedInUrl(url?: string): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim().toLowerCase();
  if (trimmed.length === 0) return undefined;
  const withoutProtocol = trimmed.replace(/^https?:\/\//, '');
  const withoutWww = withoutProtocol.replace(/^www\./, '');
  const withoutTrailingSlash = withoutWww.replace(/\/+$/, '');
  return withoutTrailingSlash.length > 0 ? withoutTrailingSlash : undefined;
}

export function computeFingerprint(input: {
  candidateEmail?: string;
  candidatePhone?: string;
  candidateLinkedInUrl?: string;
}): string {
  const parts = [
    normalizeEmail(input.candidateEmail) ?? '',
    normalizePhone(input.candidatePhone) ?? '',
    normalizeLinkedInUrl(input.candidateLinkedInUrl) ?? '',
  ];
  return createHash('sha256').update(parts.join('|')).digest('hex');
}

@Injectable()
export class CandidatesService {
  constructor(
    private readonly submissions: CandidateSubmissionRepository,
    private readonly auditLog: AuditLogRepository,
    private readonly duplicateWindowMonths: number = DUPLICATE_WINDOW_MONTHS,
  ) {}

  async submitCandidate(input: SubmitCandidateInput): Promise<CandidateSubmission> {
    const fingerprint = computeFingerprint(input);
    const existing = await this.submissions.findByCompanyAndFingerprint(
      input.companyId,
      fingerprint,
    );

    const windowStart = this.getWindowStart(new Date());
    const duplicate = existing.find((submission) => submission.submittedAt >= windowStart);

    if (duplicate) {
      if (!input.overrideReason || input.overrideReason.trim().length === 0) {
        throw new ConflictException({
          code: 'CANDIDATE_ALREADY_SUBMITTED',
          message: 'Candidate has already been submitted to this company.',
          originalSubmittedAt: duplicate.submittedAt.toISOString(),
        });
      }

      if (!input.isCompanyOwner) {
        throw new ForbiddenException({
          code: 'OVERRIDE_NOT_PERMITTED',
          message: 'Only company owners can override duplicate candidate submissions.',
        });
      }

      await this.auditLog.append({
        action: 'CANDIDATE_DUPLICATE_OVERRIDE',
        companyId: input.companyId,
        actorId: input.recruiterId,
        targetId: duplicate.id,
        reason: input.overrideReason.trim(),
        createdAt: new Date(),
      });
    }

    const submission: CandidateSubmission = {
      id: this.generateId(),
      companyId: input.companyId,
      recruiterId: input.recruiterId,
      candidateEmail: input.candidateEmail,
      candidatePhone: input.candidatePhone,
      candidateLinkedInUrl: input.candidateLinkedInUrl,
      fingerprint,
      submittedAt: new Date(),
    };

    return this.submissions.save(submission);
  }

  private getWindowStart(now: Date): Date {
    const start = new Date(now.getTime());
    start.setMonth(start.getMonth() - this.duplicateWindowMonths);
    return start;
  }

  private generateId(): string {
    return createHash('sha256')
      .update(`${Date.now()}-${Math.random()}`)
      .digest('hex')
      .slice(0, 24);
  }
}
