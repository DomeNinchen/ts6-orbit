/** How long a flow ran, as "0.4 s", "42 s" or "3 min 5 s". */
export function formatDuration(ms: number): string {
  const s = ms / 1000;
  // By whole seconds, so that 119.6 s is "2 min 0 s" and not "1 min 60 s".
  const whole = Math.round(s);
  return whole < 60 ? `${s.toFixed(s < 9.95 ? 1 : 0)} s` : `${Math.floor(whole / 60)} min ${whole % 60} s`;
}
