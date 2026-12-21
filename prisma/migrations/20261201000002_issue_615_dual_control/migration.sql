-- Issue #615: dual control for high-value admin actions
CREATE TYPE "AdminActionType" AS ENUM ('FORCE_RELEASE', 'REFUND', 'DISPUTE_RESOLUTION');
CREATE TYPE "AdminActionRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED');

CREATE TABLE "admin_action_requests" (
  "id" TEXT NOT NULL,
  "actionType" "AdminActionType" NOT NULL,
  "status" "AdminActionRequestStatus" NOT NULL DEFAULT 'PENDING',
  "requestedById" TEXT NOT NULL,
  "approvedById" TEXT,
  "targetType" TEXT NOT NULL,
  "targetId" TEXT NOT NULL,
  "amount" BIGINT,
  "reason" TEXT NOT NULL,
  "payload" JSONB,
  "decisionNote" TEXT,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "decidedAt" TIMESTAMP(3),
  "executedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "admin_action_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "admin_action_requests_status_expiresAt_idx" ON "admin_action_requests"("status", "expiresAt");
CREATE INDEX "admin_action_requests_requestedById_idx" ON "admin_action_requests"("requestedById");
CREATE INDEX "admin_action_requests_targetType_targetId_idx" ON "admin_action_requests"("targetType", "targetId");

INSERT INTO "system_config" ("key", "value", "updatedAt")
VALUES ('DUAL_CONTROL_THRESHOLD_STROOPS', '10000000000', NOW())
ON CONFLICT ("key") DO NOTHING;
