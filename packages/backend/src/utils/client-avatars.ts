// TeamSpeak keeps avatars in the virtual server's own repository (channel 0) as `avatar_<hash>`. The
// hash is the owner's unique ID, base64-decoded, as hex digits written with the letters a to p
// (measured on 6.0.0-beta15). Reading takes that name; deleting takes `avatar_<unique ID>` and
// refuses the hash.

/** What a hash may look like; it goes into a file name. */
export const AVATAR_HASH = /^(?:[a-p]{2}){1,64}$/;

/** The unique ID and hash an avatar's file name stands for, null for any other file. */
export function avatarOwner(fileName: string): { uid: string; hash: string } | null {
  const hash = fileName.startsWith('avatar_') ? fileName.slice('avatar_'.length) : '';
  if (!AVATAR_HASH.test(hash)) return null;
  const nibble = (i: number) => hash.charCodeAt(i) - 97;
  const bytes = Buffer.from(Array.from({ length: hash.length / 2 }, (_, i) => nibble(2 * i) * 16 + nibble(2 * i + 1)));
  return { uid: bytes.toString('base64'), hash };
}
