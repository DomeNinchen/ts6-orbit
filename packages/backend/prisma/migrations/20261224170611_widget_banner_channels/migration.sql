-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Widget" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "name" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "serverConfigId" INTEGER NOT NULL,
    "virtualServerId" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "theme" TEXT NOT NULL DEFAULT 'dark',
    "showChannelTree" BOOLEAN NOT NULL DEFAULT true,
    "showClients" BOOLEAN NOT NULL DEFAULT true,
    "hideEmptyChannels" BOOLEAN NOT NULL DEFAULT false,
    "showBanners" BOOLEAN NOT NULL DEFAULT false,
    "bannerChannels" TEXT NOT NULL DEFAULT '[]',
    "maxChannelDepth" INTEGER NOT NULL DEFAULT 5,
    "displayMode" TEXT NOT NULL DEFAULT 'simple',
    "publicPath" TEXT,
    "channelVisibility" TEXT NOT NULL DEFAULT 'all',
    "visibleChannels" TEXT NOT NULL DEFAULT '[]',
    "publicAddress" TEXT NOT NULL DEFAULT '',
    "aboutEnabled" BOOLEAN NOT NULL DEFAULT false,
    "about" TEXT NOT NULL DEFAULT '',
    "rulesEnabled" BOOLEAN NOT NULL DEFAULT false,
    "rules" TEXT NOT NULL DEFAULT '',
    "faqEnabled" BOOLEAN NOT NULL DEFAULT false,
    "faq" TEXT NOT NULL DEFAULT '[]',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Widget_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_Widget" ("about", "aboutEnabled", "channelVisibility", "createdAt", "displayMode", "enabled", "faq", "faqEnabled", "hideEmptyChannels", "id", "maxChannelDepth", "name", "publicAddress", "publicPath", "rules", "rulesEnabled", "serverConfigId", "showBanners", "showChannelTree", "showClients", "theme", "token", "updatedAt", "virtualServerId", "visibleChannels") SELECT "about", "aboutEnabled", "channelVisibility", "createdAt", "displayMode", "enabled", "faq", "faqEnabled", "hideEmptyChannels", "id", "maxChannelDepth", "name", "publicAddress", "publicPath", "rules", "rulesEnabled", "serverConfigId", "showBanners", "showChannelTree", "showClients", "theme", "token", "updatedAt", "virtualServerId", "visibleChannels" FROM "Widget";
DROP TABLE "Widget";
ALTER TABLE "new_Widget" RENAME TO "Widget";
CREATE UNIQUE INDEX "Widget_token_key" ON "Widget"("token");
CREATE UNIQUE INDEX "Widget_publicPath_key" ON "Widget"("publicPath");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
