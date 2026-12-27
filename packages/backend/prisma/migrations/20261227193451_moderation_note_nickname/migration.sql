-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_ModerationNote" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "serverConfigId" INTEGER NOT NULL,
    "sid" INTEGER NOT NULL,
    "clientUid" TEXT NOT NULL,
    "clientNickname" TEXT NOT NULL DEFAULT '',
    "caseId" INTEGER,
    "text" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdByUserId" INTEGER,
    "createdBy" TEXT NOT NULL,
    CONSTRAINT "ModerationNote_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "ModerationCase" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ModerationNote_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_ModerationNote" ("caseId", "clientUid", "createdAt", "createdBy", "createdByUserId", "id", "serverConfigId", "sid", "text") SELECT "caseId", "clientUid", "createdAt", "createdBy", "createdByUserId", "id", "serverConfigId", "sid", "text" FROM "ModerationNote";
DROP TABLE "ModerationNote";
ALTER TABLE "new_ModerationNote" RENAME TO "ModerationNote";
CREATE INDEX "ModerationNote_serverConfigId_sid_clientUid_idx" ON "ModerationNote"("serverConfigId", "sid", "clientUid");
CREATE INDEX "ModerationNote_caseId_idx" ON "ModerationNote"("caseId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
