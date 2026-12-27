-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_RestoredId" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "serverConfigId" INTEGER NOT NULL,
    "sid" INTEGER NOT NULL,
    "serverUid" TEXT NOT NULL,
    "sourceUid" TEXT NOT NULL,
    "sourceName" TEXT NOT NULL DEFAULT '',
    "kind" TEXT NOT NULL,
    "oldId" INTEGER NOT NULL,
    "newId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT NOT NULL,
    CONSTRAINT "RestoredId_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_RestoredId" ("createdAt", "createdBy", "id", "kind", "name", "newId", "oldId", "serverConfigId", "serverUid", "sid", "sourceUid") SELECT "createdAt", "createdBy", "id", "kind", "name", "newId", "oldId", "serverConfigId", "serverUid", "sid", "sourceUid" FROM "RestoredId";
DROP TABLE "RestoredId";
ALTER TABLE "new_RestoredId" RENAME TO "RestoredId";
CREATE UNIQUE INDEX "RestoredId_serverConfigId_sid_serverUid_sourceUid_kind_oldId_newId_key" ON "RestoredId"("serverConfigId", "sid", "serverUid", "sourceUid", "kind", "oldId", "newId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
