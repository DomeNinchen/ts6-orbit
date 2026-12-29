-- CreateTable
CREATE TABLE "PortalTicket" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "serverConfigId" INTEGER NOT NULL,
    "sid" INTEGER NOT NULL,
    "uid" TEXT NOT NULL,
    "nickname" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" DATETIME,
    "closedBy" TEXT,
    CONSTRAINT "PortalTicket_serverConfigId_fkey" FOREIGN KEY ("serverConfigId") REFERENCES "TsServerConfig" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PortalTicketMessage" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "ticketId" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "author" TEXT,
    "authorUserId" INTEGER,
    "notice" TEXT,
    "pendingNotice" TEXT,
    CONSTRAINT "PortalTicketMessage_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "PortalTicket" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "PortalTicket_serverConfigId_sid_status_updatedAt_idx" ON "PortalTicket"("serverConfigId", "sid", "status", "updatedAt");

-- CreateIndex
CREATE INDEX "PortalTicket_serverConfigId_sid_uid_idx" ON "PortalTicket"("serverConfigId", "sid", "uid");

-- CreateIndex
CREATE INDEX "PortalTicketMessage_ticketId_idx" ON "PortalTicketMessage"("ticketId");
