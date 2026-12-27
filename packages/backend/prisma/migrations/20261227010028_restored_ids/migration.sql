-- CreateTable
CREATE TABLE "RestoredId" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "serverConfigId" INTEGER NOT NULL,
    "sid" INTEGER NOT NULL,
    "serverUid" TEXT NOT NULL,
    "sourceUid" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "oldId" INTEGER NOT NULL,
    "newId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT NOT NULL,
    CONSTRAINT "RestoredId_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "RestoredId_serverConfigId_sid_serverUid_sourceUid_kind_oldId_newId_key" ON "RestoredId"("serverConfigId", "sid", "serverUid", "sourceUid", "kind", "oldId", "newId");
