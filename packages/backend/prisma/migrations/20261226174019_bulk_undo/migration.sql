-- CreateTable
CREATE TABLE "BulkUndo" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" DATETIME NOT NULL,
    "userId" INTEGER NOT NULL,
    "username" TEXT NOT NULL,
    "serverConfigId" INTEGER NOT NULL,
    "sid" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "data" TEXT NOT NULL,
    "undoneAt" DATETIME,
    "undoneBy" TEXT
);
