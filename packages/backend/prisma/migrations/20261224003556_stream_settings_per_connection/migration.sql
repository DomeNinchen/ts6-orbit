-- CreateTable
CREATE TABLE "StreamSettings" (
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
    CONSTRAINT "StreamSettings_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- The values used to be one set for the whole app, in AppSetting. Every existing connection takes them over;
-- a key that was never saved gets the value the app shipped with. Nothing saved at all: no rows, the shipped values apply.
INSERT INTO "StreamSettings" ("serverConfigId", "preset", "framerate", "bitrate", "volume", "idleStopMinutes", "maxVideoMinutes", "liveAudioEnabled", "liveVideoEnabled", "liveMaxMinutes")
SELECT
    "id",
    COALESCE((SELECT "value" FROM "AppSetting" WHERE "key" = 'stream_default_preset'), '1080p'),
    COALESCE((SELECT CAST("value" AS INTEGER) FROM "AppSetting" WHERE "key" = 'stream_default_framerate'), 60),
    COALESCE((SELECT "value" FROM "AppSetting" WHERE "key" = 'stream_default_bitrate'), '6000k'),
    COALESCE((SELECT CAST("value" AS INTEGER) FROM "AppSetting" WHERE "key" = 'stream_default_volume'), 10),
    COALESCE((SELECT CAST("value" AS INTEGER) FROM "AppSetting" WHERE "key" = 'stream_idle_stop_minutes'), 0),
    COALESCE((SELECT CAST("value" AS INTEGER) FROM "AppSetting" WHERE "key" = 'stream_max_video_minutes'), 15),
    COALESCE((SELECT "value" = 'true' FROM "AppSetting" WHERE "key" = 'stream_live_audio_enabled'), true),
    COALESCE((SELECT "value" = 'true' FROM "AppSetting" WHERE "key" = 'stream_live_video_enabled'), false),
    COALESCE((SELECT CAST("value" AS INTEGER) FROM "AppSetting" WHERE "key" = 'stream_live_max_minutes'), 0)
FROM "TsServerConfig"
WHERE EXISTS (SELECT 1 FROM "AppSetting" WHERE "key" LIKE 'stream\_%' ESCAPE '\');
