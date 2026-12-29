/** A client's TeamSpeak avatar as it lies on the virtual server. */
export interface ClientAvatar {
  /** The owner's unique ID. */
  uid: string;
  /** Names the picture in the API. */
  hash: string;
  /** Last change in milliseconds; a new picture gets a new one. */
  modified: number;
}
