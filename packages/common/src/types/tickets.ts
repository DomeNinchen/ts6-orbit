import type { UserAvatarRef } from './auth.js';
import type { ModerationWarningNotice } from './moderation.js';

// Support tickets (#706): a TeamSpeak user writes one in the self-service portal, the team answers in the web interface.

/** open: waits for the team; answered: waits for the user; closed: a new message of either side opens it again. */
export const TICKET_STATUSES = ['open', 'answered', 'closed'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const TICKET_LIMITS = {
  subjectMax: 100,
  /** Together with the subject still one private message in any script: TeamSpeak 6.0.0-beta15 takes 8192 bytes. */
  textMax: 2000,
  /** Tickets of one identity that are not closed. */
  notClosedMax: 3,
  /** What one identity may write, new tickets included. */
  messagesPerHour: 20,
} as const;

export interface PortalTicketSummary {
  id: number;
  subject: string;
  status: TicketStatus;
  createdAt: string;
  updatedAt: string;
}

/** A ticket as its own user sees it: of the team only that it was the team. */
export interface PortalTicketView extends PortalTicketSummary {
  messages: { id: number; fromTeam: boolean; text: string; createdAt: string }[];
}

export interface TicketSummary extends PortalTicketSummary {
  uid: string;
  nickname: string;
}

export interface TicketList {
  items: TicketSummary[];
  /** How many match; the list holds the newest of them. */
  total: number;
}

export interface TicketMessageEntry {
  id: number;
  /** The web user who answered; null: the ticket's own user. */
  author: string | null;
  text: string;
  createdAt: string;
  /** How an answer reached the user in TeamSpeak; null on the user's own messages. */
  notice: ModerationWarningNotice | null;
  userAvatar?: UserAvatarRef;
}

export interface TicketView extends TicketSummary {
  closedAt: string | null;
  /** The web user who closed it; null: its own user did. */
  closedBy: string | null;
  messages: TicketMessageEntry[];
}

/** The private message an answer arrives in. No words to translate: the manager does not know the user's language. */
export const ticketAnswerMessage = (t: { id: number; subject: string }, text: string) => `Ticket #${t.id}: ${t.subject}\n\n${text}`;
