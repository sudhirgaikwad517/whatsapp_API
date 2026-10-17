-- AlterTable
ALTER TABLE "Organization" ADD COLUMN "messagingPausedAt" TIMESTAMP(3);
ALTER TABLE "Organization" ADD COLUMN "messagingPausedUntil" TIMESTAMP(3);
ALTER TABLE "Organization" ADD COLUMN "messagingPauseScope" VARCHAR(20);
ALTER TABLE "Organization" ADD COLUMN "messagingPauseReason" TEXT;
ALTER TABLE "Organization" ADD COLUMN "dailyMarketingLimit" INTEGER;
ALTER TABLE "Organization" ADD COLUMN "highRiskContentApproved" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Campaign" ADD COLUMN "consentConfirmedAt" TIMESTAMP(3);
ALTER TABLE "Campaign" ADD COLUMN "consentConfirmedById" UUID;
ALTER TABLE "Campaign" ADD COLUMN "pausedReason" TEXT;
