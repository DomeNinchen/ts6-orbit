-- AlterTable
ALTER TABLE "ModerationWarning" ADD COLUMN "notice" TEXT;
ALTER TABLE "ModerationWarning" ADD COLUMN "pendingNotice" TEXT;

-- CreateTable
CREATE TABLE "ModerationSuggestion" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "serverConfigId" INTEGER NOT NULL,
    "sid" INTEGER NOT NULL,
    "clientUid" TEXT NOT NULL,
    "lastWarningId" INTEGER NOT NULL,
    "outcome" TEXT NOT NULL,
    "rule" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdByUserId" INTEGER,
    "createdBy" TEXT NOT NULL,
    CONSTRAINT "ModerationSuggestion_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ModerationDroppedComplaint" (
    "externalKey" TEXT NOT NULL PRIMARY KEY,
    "serverConfigId" INTEGER NOT NULL,
    "sid" INTEGER NOT NULL,
    CONSTRAINT "ModerationDroppedComplaint_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "ModerationSuggestion_serverConfigId_sid_clientUid_lastWarningId_key" ON "ModerationSuggestion"("serverConfigId", "sid", "clientUid", "lastWarningId");

-- CreateIndex
CREATE INDEX "ModerationDroppedComplaint_serverConfigId_sid_idx" ON "ModerationDroppedComplaint"("serverConfigId", "sid");
