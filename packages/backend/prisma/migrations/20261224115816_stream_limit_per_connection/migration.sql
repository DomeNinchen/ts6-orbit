-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_StreamSettings" (
    "serverConfigId" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "preset" TEXT NOT NULL,
    "framerate" INTEGER NOT NULL,
    "bitrate" TEXT NOT NULL,
    "volume" INTEGER NOT NULL,
    "idleStopMinutes" INTEGER NOT NULL,
    "maxVideoMinutes" INTEGER NOT NULL,
    "liveAudioEnabled" BOOLEAN NOT NULL,
    "liveVideoEnabled" BOOLEAN NOT NULL,
    "liveMaxMinutes" INTEGER NOT NULL,
    "maxStreams" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "StreamSettings_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_StreamSettings" ("bitrate", "framerate", "idleStopMinutes", "liveAudioEnabled", "liveMaxMinutes", "liveVideoEnabled", "maxVideoMinutes", "preset", "serverConfigId", "volume") SELECT "bitrate", "framerate", "idleStopMinutes", "liveAudioEnabled", "liveMaxMinutes", "liveVideoEnabled", "maxVideoMinutes", "preset", "serverConfigId", "volume" FROM "StreamSettings";
DROP TABLE "StreamSettings";
ALTER TABLE "new_StreamSettings" RENAME TO "StreamSettings";
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
