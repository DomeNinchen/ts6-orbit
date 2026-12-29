-- CreateTable
CREATE TABLE "PortalChannel" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "serverConfigId" INTEGER NOT NULL,
    "sid" INTEGER NOT NULL,
    "uid" TEXT NOT NULL,
    "cldbid" INTEGER NOT NULL,
    "nickname" TEXT NOT NULL,
    "cid" INTEGER NOT NULL,
    "channelUid" TEXT NOT NULL DEFAULT '',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "checkedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PortalChannel_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "PortalChannel_serverConfigId_sid_uid_key" ON "PortalChannel"("serverConfigId", "sid", "uid");
