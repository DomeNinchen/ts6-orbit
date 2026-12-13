/**
 * TeamSpeak reports a refused power check by the *needed* value of the other
 * side (e.g. i_client_needed_private_textmessage_power of the recipient),
 * while what an admin has to raise is the bot's own power
 * (i_client_private_textmessage_power). Returns that power's name, or null
 * when the permission is no such needed value. The pattern covers exactly the
 * TS6 permissions that have this counterpart (checked against permissionlist,
 * beta15); i_needed_modify_power_* and b_* have none.
 */
export function ownPowerFor(permission: string): string | null {
  const m = /^(i_(?:client|channel|group|ft))_needed_(\w+_power)$/.exec(permission);
  return m ? `${m[1]}_${m[2]}` : null;
}
