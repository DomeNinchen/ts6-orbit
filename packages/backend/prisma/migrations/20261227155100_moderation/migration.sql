-- CreateTable
CREATE TABLE "ModerationSettings" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "serverConfigId" INTEGER NOT NULL,
    "sid" INTEGER NOT NULL,
    "settings" TEXT NOT NULL,
    CONSTRAINT "ModerationSettings_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ModerationCase" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "serverConfigId" INTEGER NOT NULL,
    "sid" INTEGER NOT NULL,
    "clientUid" TEXT NOT NULL,
    "clientNickname" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "status" TEXT NOT NULL DEFAULT 'open',
    "assigneeUserId" INTEGER,
    "assignee" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdByUserId" INTEGER,
    "createdBy" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL,
    "closedAt" DATETIME,
    "closedBy" TEXT,
    "closingNote" TEXT,
    CONSTRAINT "ModerationCase_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ModerationReport" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "caseId" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "reporterUid" TEXT,
    "reporterName" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "reportedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "externalKey" TEXT,
    CONSTRAINT "ModerationReport_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "ModerationCase" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ModerationWarning" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "serverConfigId" INTEGER NOT NULL,
    "sid" INTEGER NOT NULL,
    "clientUid" TEXT NOT NULL,
    "caseId" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdByUserId" INTEGER,
    "createdBy" TEXT NOT NULL,
    "expiresAt" DATETIME,
    "liftedAt" DATETIME,
    "liftedBy" TEXT,
    "liftReason" TEXT,
    CONSTRAINT "ModerationWarning_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "ModerationCase" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ModerationWarning_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ModerationNote" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "serverConfigId" INTEGER NOT NULL,
    "sid" INTEGER NOT NULL,
    "clientUid" TEXT NOT NULL,
    "caseId" INTEGER,
    "text" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdByUserId" INTEGER,
    "createdBy" TEXT NOT NULL,
    CONSTRAINT "ModerationNote_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "ModerationCase" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ModerationNote_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ModerationAction" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "serverConfigId" INTEGER NOT NULL,
    "sid" INTEGER NOT NULL,
    "clientUid" TEXT NOT NULL,
    "clientNickname" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "actorUserId" INTEGER,
    "actor" TEXT NOT NULL,
    "reason" TEXT,
    "channelId" INTEGER,
    "durationSeconds" INTEGER,
    "banids" TEXT,
    "liftedAt" DATETIME,
    "liftedBy" TEXT,
    "caseId" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ModerationAction_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "ModerationCase" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ModerationAction_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_TemporaryServerGroup" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "serverConfigId" INTEGER NOT NULL,
    "sid" INTEGER NOT NULL,
    "sgid" INTEGER NOT NULL,
    "cldbid" INTEGER NOT NULL,
    "clientUid" TEXT NOT NULL,
    "clientNickname" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "grantedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "grantedByUserId" INTEGER,
    "grantedBy" TEXT NOT NULL,
    "via" TEXT NOT NULL DEFAULT 'main',
    "wasMember" BOOLEAN NOT NULL DEFAULT false,
    "state" TEXT NOT NULL DEFAULT 'active',
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" DATETIME,
    "endedAt" DATETIME,
    "deadlineSetAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "warnedBeforeMin" INTEGER,
    "pendingNotice" TEXT,
    "lastNotice" TEXT,
    "caseId" INTEGER,
    CONSTRAINT "TemporaryServerGroup_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "ModerationCase" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "TemporaryServerGroup_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_TemporaryServerGroup" ("attempts", "cldbid", "clientNickname", "clientUid", "deadlineSetAt", "endedAt", "error", "expiresAt", "grantedAt", "grantedBy", "grantedByUserId", "id", "lastNotice", "nextAttemptAt", "pendingNotice", "serverConfigId", "sgid", "sid", "state", "via", "warnedBeforeMin", "wasMember") SELECT "attempts", "cldbid", "clientNickname", "clientUid", "deadlineSetAt", "endedAt", "error", "expiresAt", "grantedAt", "grantedBy", "grantedByUserId", "id", "lastNotice", "nextAttemptAt", "pendingNotice", "serverConfigId", "sgid", "sid", "state", "via", "warnedBeforeMin", "wasMember" FROM "TemporaryServerGroup";
DROP TABLE "TemporaryServerGroup";
ALTER TABLE "new_TemporaryServerGroup" RENAME TO "TemporaryServerGroup";
CREATE INDEX "TemporaryServerGroup_nextAttemptAt_idx" ON "TemporaryServerGroup"("nextAttemptAt");
CREATE INDEX "TemporaryServerGroup_serverConfigId_sid_sgid_cldbid_idx" ON "TemporaryServerGroup"("serverConfigId", "sid", "sgid", "cldbid");
CREATE INDEX "TemporaryServerGroup_serverConfigId_sid_clientUid_idx" ON "TemporaryServerGroup"("serverConfigId", "sid", "clientUid");
CREATE INDEX "TemporaryServerGroup_caseId_idx" ON "TemporaryServerGroup"("caseId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE UNIQUE INDEX "ModerationSettings_serverConfigId_sid_key" ON "ModerationSettings"("serverConfigId", "sid");

-- CreateIndex
CREATE INDEX "ModerationCase_serverConfigId_sid_status_updatedAt_idx" ON "ModerationCase"("serverConfigId", "sid", "status", "updatedAt");

-- CreateIndex
CREATE INDEX "ModerationCase_serverConfigId_sid_clientUid_idx" ON "ModerationCase"("serverConfigId", "sid", "clientUid");

-- CreateIndex
CREATE UNIQUE INDEX "ModerationReport_externalKey_key" ON "ModerationReport"("externalKey");

-- CreateIndex
CREATE INDEX "ModerationReport_caseId_idx" ON "ModerationReport"("caseId");

-- CreateIndex
CREATE INDEX "ModerationWarning_serverConfigId_sid_clientUid_idx" ON "ModerationWarning"("serverConfigId", "sid", "clientUid");

-- CreateIndex
CREATE INDEX "ModerationWarning_caseId_idx" ON "ModerationWarning"("caseId");

-- CreateIndex
CREATE INDEX "ModerationNote_serverConfigId_sid_clientUid_idx" ON "ModerationNote"("serverConfigId", "sid", "clientUid");

-- CreateIndex
CREATE INDEX "ModerationNote_caseId_idx" ON "ModerationNote"("caseId");

-- CreateIndex
CREATE INDEX "ModerationAction_serverConfigId_sid_clientUid_createdAt_idx" ON "ModerationAction"("serverConfigId", "sid", "clientUid", "createdAt");

-- CreateIndex
CREATE INDEX "ModerationAction_createdAt_idx" ON "ModerationAction"("createdAt");

-- CreateIndex
CREATE INDEX "ModerationAction_caseId_idx" ON "ModerationAction"("caseId");
