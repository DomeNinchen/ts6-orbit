-- AlterTable
ALTER TABLE "Song" ADD COLUMN "channelHandle" TEXT;
ALTER TABLE "Song" ADD COLUMN "channelId" TEXT;

-- CreateTable
CREATE TABLE "MusicBlockEntry" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "serverConfigId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MusicBlockEntry_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MusicFavorite" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "serverConfigId" INTEGER NOT NULL,
    "uid" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "artist" TEXT,
    "url" TEXT,
    "songId" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MusicFavorite_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "MusicFavorite_songId_fkey" FOREIGN KEY ("songId") REFERENCES "Song" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_MusicBot" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "name" TEXT NOT NULL,
    "serverConfigId" INTEGER NOT NULL,
    "nickname" TEXT NOT NULL DEFAULT 'MusicBot',
    "serverPassword" TEXT,
    "defaultChannel" TEXT,
    "channelPassword" TEXT,
    "voicePort" INTEGER NOT NULL DEFAULT 9987,
    "volume" INTEGER NOT NULL DEFAULT 50,
    "identityData" TEXT,
    "autoStart" BOOLEAN NOT NULL DEFAULT false,
    "streamPreset" TEXT NOT NULL DEFAULT '720p',
    "sidecarPort" INTEGER NOT NULL DEFAULT 9800,
    "descriptionTemplate" TEXT,
    "avatarData" BLOB,
    "avatarMimeType" TEXT,
    "autoplayMode" TEXT NOT NULL DEFAULT 'none',
    "autoplaySongId" INTEGER,
    "autoplayRadioStationId" INTEGER,
    "idlePauseMinutes" INTEGER NOT NULL DEFAULT 0,
    "voteSkipEnabled" BOOLEAN NOT NULL DEFAULT true,
    "voteSkipPercent" INTEGER NOT NULL DEFAULT 50,
    "voteSkipMinVotes" INTEGER NOT NULL DEFAULT 1,
    "voteSkipHint" BOOLEAN NOT NULL DEFAULT false,
    "fairQueue" BOOLEAN NOT NULL DEFAULT false,
    "normalizeLoudness" BOOLEAN NOT NULL DEFAULT false,
    "loudnessTargetLufs" REAL NOT NULL DEFAULT -16,
    "clientPlatform" TEXT NOT NULL DEFAULT 'Linux',
    "requestLimitCount" INTEGER NOT NULL DEFAULT 0,
    "requestLimitMinutes" INTEGER NOT NULL DEFAULT 10,
    "requestQueueMax" INTEGER NOT NULL DEFAULT 0,
    "requestExemptGroups" TEXT NOT NULL DEFAULT '',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "MusicBot_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "MusicBot_autoplaySongId_fkey" FOREIGN KEY ("autoplaySongId") REFERENCES "Song" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "MusicBot_autoplayRadioStationId_fkey" FOREIGN KEY ("autoplayRadioStationId") REFERENCES "RadioStation" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_MusicBot" ("autoStart", "autoplayMode", "autoplayRadioStationId", "autoplaySongId", "avatarData", "avatarMimeType", "channelPassword", "clientPlatform", "createdAt", "defaultChannel", "descriptionTemplate", "fairQueue", "id", "identityData", "idlePauseMinutes", "loudnessTargetLufs", "name", "nickname", "normalizeLoudness", "serverConfigId", "serverPassword", "sidecarPort", "streamPreset", "updatedAt", "voicePort", "volume", "voteSkipEnabled", "voteSkipHint", "voteSkipMinVotes", "voteSkipPercent") SELECT "autoStart", "autoplayMode", "autoplayRadioStationId", "autoplaySongId", "avatarData", "avatarMimeType", "channelPassword", "clientPlatform", "createdAt", "defaultChannel", "descriptionTemplate", "fairQueue", "id", "identityData", "idlePauseMinutes", "loudnessTargetLufs", "name", "nickname", "normalizeLoudness", "serverConfigId", "serverPassword", "sidecarPort", "streamPreset", "updatedAt", "voicePort", "volume", "voteSkipEnabled", "voteSkipHint", "voteSkipMinVotes", "voteSkipPercent" FROM "MusicBot";
DROP TABLE "MusicBot";
ALTER TABLE "new_MusicBot" RENAME TO "MusicBot";
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE UNIQUE INDEX "MusicBlockEntry_serverConfigId_kind_value_key" ON "MusicBlockEntry"("serverConfigId", "kind", "value");

-- CreateIndex
CREATE UNIQUE INDEX "MusicFavorite_serverConfigId_uid_key_key" ON "MusicFavorite"("serverConfigId", "uid", "key");
