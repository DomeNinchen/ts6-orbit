-- CreateTable
CREATE TABLE "RadioLibraryStation" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "name" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "genre" TEXT,
    "imageUrl" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE UNIQUE INDEX "RadioLibraryStation_url_key" ON "RadioLibraryStation"("url");

-- Shared station library (#553): the own stations already added on a server go into the library once,
-- one per URL (the oldest one's name and genre). The built-in stations (RADIO_PRESETS in
-- radio-library.routes.ts, plus BBC Radio 1 and the http Jazz Radio URL that PR #564 removed) are in the
-- library anyway, and a server's copy of one is no own station: left out.
-- The servers' own stations (RadioStation) are not touched.
INSERT INTO "RadioLibraryStation" ("name", "url", "genre", "imageUrl", "createdAt")
SELECT "name", "url", "genre", "imageUrl", "createdAt" FROM "RadioStation"
WHERE "id" IN (SELECT MIN("id") FROM "RadioStation" GROUP BY "url")
  AND "url" NOT IN (
    'https://wdr-1live-live.icecast.wdr.de/wdr/1live/live/mp3/128/stream.mp3',
    'https://wdr-wdr2-rheinland.icecast.wdr.de/wdr/wdr2/rheinland/mp3/128/stream.mp3',
    'https://liveradio.swr.de/sw282p3/swr3/play.mp3',
    'https://streams.bigfm.de/bigfm-deutschland-128-mp3',
    'https://listen.technobase.fm/tunein-mp3-pls',
    'https://listen.hardbase.fm/tunein-mp3-pls',
    'https://listen.housetime.fm/tunein-mp3-pls',
    'https://listen.trancebase.fm/tunein-mp3-pls',
    'https://play.streamafrica.net/lofiradio',
    'http://stream.live.vc.bbcmedia.co.uk/bbc_radio_one',
    'https://media-ice.musicradio.com/ClassicFMMP3',
    'https://ais-sa5.cdnstream1.com/b75154_128mp3',
    'http://jazz-wr04.ice.infomaniak.ch/jazz-wr04-128.mp3',
    'https://jazz-wr04.ice.infomaniak.ch/jazz-wr04-128.mp3',
    'https://stream.sunshine-live.de/live/mp3-192/stream.sunshine-live.de/',
    'https://streams.radiobob.de/bob-live/mp3-192/mediaplayer',
    'https://st01.dlf.de/dlf/01/128/mp3/stream.mp3'
  )
ORDER BY "name";
