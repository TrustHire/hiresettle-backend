import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { S3Service } from './s3.service';
import { DistributedLockService } from '../lock/distributed-lock.service';

/**
 * S3CleanupService
 *
 * Removes orphaned S3 objects that were uploaded but never referenced in the database.
 * This handles cases where:
 * 1. A presigned URL was generated but the upload was never completed
 * 2. An upload completed but the DB record was never created (crash/error)
 * 3. Files were uploaded for testing/preview but never finalized
 *
 * The service runs daily and only removes objects older than the configured grace period
 * that have no corresponding DB reference in either:
 * - User.avatarUrl (for avatar uploads)
 * - DisputeEvidence.s3Path (for evidence uploads)
 * - KycDocument.s3Path (for KYC uploads)
 * - CandidateSubmission.resumeS3Key (for resume uploads)
 */
@Injectable()
export class S3CleanupService {
  private readonly logger = new Logger(S3CleanupService.name);
  private readonly gracePeriodHours: number;

  constructor(
    private readonly s3: S3Service,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly lock: DistributedLockService,
  ) {
    this.gracePeriodHours = this.config.get<number>('S3_CLEANUP_GRACE_PERIOD_HOURS', 24);
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM, { timeZone: 'UTC' })
  async cleanupOrphanedUploads() {
    const token = await this.lock.tryAcquireLock('cron:s3-cleanup', 3_600_000);
    if (!token) return;
    try {
      this.logger.log('Starting orphaned S3 uploads cleanup job...');

      const cutoffDate = new Date();
      cutoffDate.setHours(cutoffDate.getHours() - this.gracePeriodHours);

      let totalDeleted = 0;

      try {
        // Cleanup orphaned avatars
        const deletedAvatars = await this.cleanupOrphanedAvatars(cutoffDate);
        totalDeleted += deletedAvatars;

        // Cleanup orphaned evidence uploads
        const deletedEvidence = await this.cleanupOrphanedEvidence(cutoffDate);
        totalDeleted += deletedEvidence;

        // Cleanup orphaned KYC uploads
        const deletedKyc = await this.cleanupOrphanedKyc(cutoffDate);
        totalDeleted += deletedKyc;

        // Cleanup orphaned resume uploads
        const deletedResumes = await this.cleanupOrphanedResumes(cutoffDate);
        totalDeleted += deletedResumes;

        this.logger.log(
          `Cleanup completed. Deleted ${totalDeleted} orphaned objects (grace period: ${this.gracePeriodHours}h)`,
        );
      } catch (error) {
        this.logger.error('Failed to cleanup orphaned S3 uploads:', error.message);
      }
    } finally {
      await this.lock.releaseLock('cron:s3-cleanup', token);
    }
  }

  /**
   * Cleanup orphaned avatar uploads in the avatars/ prefix.
   */
  private async cleanupOrphanedAvatars(cutoffDate: Date): Promise<number> {
    const avatarObjects = await this.s3.listObjects('avatars/');
    const referencedAvatars = await this.getReferencedAvatarPaths();

    let deleted = 0;

    for (const obj of avatarObjects) {
      if (obj.lastModified > cutoffDate) {
        continue; // Skip objects within grace period
      }

      // Check if this S3 path is referenced in any User.avatarUrl
      const isReferenced = referencedAvatars.some(
        (avatarUrl) => avatarUrl && avatarUrl.includes(obj.key),
      );

      if (!isReferenced) {
        await this.s3.deleteObject(obj.key);
        deleted++;
        this.logger.debug(`Deleted orphaned avatar: ${obj.key}`);
      }
    }

    this.logger.log(`Deleted ${deleted} orphaned avatar(s)`);
    return deleted;
  }

  /**
   * Cleanup orphaned evidence uploads in the evidence/ prefix.
   */
  private async cleanupOrphanedEvidence(cutoffDate: Date): Promise<number> {
    const evidenceObjects = await this.s3.listObjects('evidence/');
    const referencedPaths = await this.getReferencedEvidencePaths();

    let deleted = 0;

    for (const obj of evidenceObjects) {
      if (obj.lastModified > cutoffDate) {
        continue; // Skip objects within grace period
      }

      // Check if this S3 path is referenced in DisputeEvidence.s3Path
      const isReferenced = referencedPaths.includes(obj.key);

      if (!isReferenced) {
        await this.s3.deleteObject(obj.key);
        deleted++;
        this.logger.debug(`Deleted orphaned evidence: ${obj.key}`);
      }
    }

    this.logger.log(`Deleted ${deleted} orphaned evidence file(s)`);
    return deleted;
  }

  /**
   * Cleanup orphaned KYC uploads in the kyc/ prefix.
   */
  private async cleanupOrphanedKyc(cutoffDate: Date): Promise<number> {
    const kycObjects = await this.s3.listObjects('kyc/');
    const referencedPaths = await this.getReferencedKycPaths();

    let deleted = 0;

    for (const obj of kycObjects) {
      if (obj.lastModified > cutoffDate) {
        continue;
      }

      if (!referencedPaths.includes(obj.key)) {
        await this.s3.deleteObject(obj.key);
        deleted++;
        this.logger.debug(`Deleted orphaned KYC document: ${obj.key}`);
      }
    }

    this.logger.log(`Deleted ${deleted} orphaned KYC file(s)`);
    return deleted;
  }

  /**
   * Cleanup orphaned resume uploads in the resumes/ prefix.
   *
   * Anonymised submissions have their resume reference cleared (and the file
   * deleted by the retention job), so any resume object still present in S3
   * without a matching submission reference is orphaned.
   */
  private async cleanupOrphanedResumes(cutoffDate: Date): Promise<number> {
    const resumeObjects = await this.s3.listObjects('resumes/');
    const referencedPaths = await this.getReferencedResumePaths();

    let deleted = 0;

    for (const obj of resumeObjects) {
      if (obj.lastModified > cutoffDate) {
        continue; // Skip objects within grace period
      }

      if (!referencedPaths.includes(obj.key)) {
        await this.s3.deleteObject(obj.key);
        deleted++;
        this.logger.debug(`Deleted orphaned resume: ${obj.key}`);
      }
    }

    this.logger.log(`Deleted ${deleted} orphaned resume file(s)`);
    return deleted;
  }

  /**
   * Get all avatar URLs referenced in the database.
   */
  private async getReferencedAvatarPaths(): Promise<(string | null)[]> {
    const users = await this.prisma.user.findMany({
      where: {
        avatarUrl: { not: null },
      },
      select: { avatarUrl: true },
    });

    return users.map((u) => u.avatarUrl);
  }

  /**
   * Get all S3 paths referenced in DisputeEvidence.
   */
  private async getReferencedEvidencePaths(): Promise<string[]> {
    const evidences = await this.prisma.disputeEvidence.findMany({
      select: { s3Path: true },
    });

    return evidences.map((e) => e.s3Path);
  }

  /**
   * Get all S3 paths referenced in KycDocument.
   */
  private async getReferencedKycPaths(): Promise<string[]> {
    const docs = await this.prisma.kycDocument.findMany({
      select: { s3Path: true },
    });

    return docs.map((d) => d.s3Path);
  }

  /**
   * Get all resume S3 keys referenced by candidate submissions.
   *
   * Includes anonymised submissions: their resume reference should already have
   * been cleared (and the file deleted) by the retention job, so any remaining
   * reference is still treated as live to avoid deleting data that is still
   * linked from the database.
   */
  private async getReferencedResumePaths(): Promise<string[]> {
    const submissions = await this.prisma.candidateSubmission.findMany({
      where: {
        resumeS3Key: { not: null },
      },
      select: { resumeS3Key: true },
    });

    return submissions
      .map((s) => s.resumeS3Key)
      .filter((key): key is string => !!key);
  }
}