// TeamSpeak counts these limits in UTF-8 bytes, not characters (measured on 6.0.0-beta15).
export const CHANNEL_TOPIC_MAX_BYTES = 255;
export const CHANNEL_DESCRIPTION_MAX_BYTES = 8192;
export const WELCOME_MESSAGE_MAX_BYTES = 1024;
export const TEXT_MESSAGE_MAX_BYTES = 8192;

/** This one counts characters. */
export const HOST_MESSAGE_MAX_LENGTH = 200;

/** The length of a text in UTF-8 bytes. (This package has no DOM or Node types, so no TextEncoder.) */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}
