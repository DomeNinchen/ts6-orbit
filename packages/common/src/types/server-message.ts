import type { BulkOutcome, BulkResult } from './bulk.js';

/** One virtual server a message goes to (#707). */
export interface ServerMessageTarget {
  configId: number;
  sid: number;
}

/** What happened (or, in the preview, would happen) on one of them. `name` is "connection / virtual server". */
export interface ServerMessageOutcome extends BulkOutcome, ServerMessageTarget {
  /** The name everyone there sees as the sender: the connection's query login. */
  sender?: string;
}

export interface ServerMessageResult extends BulkResult {
  outcomes: ServerMessageOutcome[];
}
