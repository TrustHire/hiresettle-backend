-- Issue #614: admin review queue for high-risk engagements
ALTER TYPE "EngagementStatus" ADD VALUE IF NOT EXISTS 'PENDING_REVIEW';

ALTER TABLE "engagements"
  ADD COLUMN "riskScore" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "riskSignals" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "riskReviewedAt" TIMESTAMP(3),
  ADD COLUMN "riskReviewedBy" TEXT,
  ADD COLUMN "riskReviewNote" TEXT;
