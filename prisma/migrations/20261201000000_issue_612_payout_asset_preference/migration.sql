-- Issue #612: recruiter payout asset preference
ALTER TABLE "users"
  ADD COLUMN "preferredPayoutAsset" TEXT,
  ADD COLUMN "maxPayoutSlippageBps" INTEGER DEFAULT 100;

CREATE TABLE "milestone_payouts" (
  "id" TEXT NOT NULL,
  "engagementId" TEXT NOT NULL,
  "milestoneIndex" INTEGER NOT NULL,
  "sourceAsset" TEXT NOT NULL,
  "sourceAmount" TEXT NOT NULL,
  "deliveredAsset" TEXT NOT NULL,
  "deliveredAmount" TEXT NOT NULL,
  "exchangeRate" TEXT NOT NULL,
  "pathUsed" BOOLEAN NOT NULL DEFAULT false,
  "txHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "milestone_payouts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "milestone_payouts_engagementId_milestoneIndex_key"
  ON "milestone_payouts"("engagementId", "milestoneIndex");
