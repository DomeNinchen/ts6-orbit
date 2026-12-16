/**
 * A log line with control characters (line breaks, escape sequences, ...) replaced by "?", for lines that
 * carry text someone typed (usernames, file names, paths): such text cannot start a forged line of its own.
 */
export function logLine(text: string): string {
  return text.replace(/\p{Cc}/gu, '?');
}
