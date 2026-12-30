import { useTranslation } from 'react-i18next';

interface LeftOut {
  /** Rules whose pattern takes too long or too much memory. */
  bans?: Array<{ banid: number; serverName?: string | null }>;
  /** How many more were not tried, because the ones before them took too long. */
  untried?: number;
}

/** Which ban rules a check left out, and why; nothing when it took all of them. */
export function UncheckedBans({ bans = [], untried = 0 }: LeftOut) {
  const { t } = useTranslation();
  const names = bans.map(({ banid, serverName }) => (serverName ? `#${banid} (${serverName})` : `#${banid}`)).join(', ');
  const text = [
    bans.length > 0 && t('components.uncheckedBans.tooComplex', { count: bans.length, bans: names }),
    untried > 0 && t('components.uncheckedBans.untried', { count: untried }),
  ].filter(Boolean).join(' ');
  return text ? <p className="text-xs text-amber-800 dark:text-amber-400" data-testid="unchecked-bans">{text}</p> : null;
}
