import { useTranslation } from 'react-i18next';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { useAssignableServerGroups } from '@/hooks/use-groups';
import { useSelectedServer, useVirtualServers } from '@/hooks/use-servers';

/** The server groups that a music bot's request limits and the blocklist do not apply to (#704), as comma-separated ids. */
export function ExemptGroups({ configId, voicePort, value, onChange }: { configId: number; voicePort: number; value: string; onChange: (value: string) => void }) {
  const { t } = useTranslation();
  const { hasWebQuery } = useSelectedServer(configId);
  const { data: virtualServers, error: serversError } = useVirtualServers({ configId });
  const list: any[] | undefined = Array.isArray(virtualServers) ? virtualServers : undefined;
  // The one the bot asks for its groups too (virtualServerOfPort in the backend, then 1)
  const ofPort = list?.find((s) => Number(s.virtualserver_port) === voicePort) ?? (list?.length === 1 ? list[0] : undefined);
  const { groups, error: groupsError } = useAssignableServerGroups(configId, list && Number(ofPort?.virtualserver_id ?? 1));

  const error = serversError ?? groupsError;

  const chosen = value.split(',').filter(Boolean);
  const toggle = (id: string) => onChange((chosen.includes(id) ? chosen.filter((c) => c !== id) : [...chosen, id]).join(','));
  // A deleted group, or one of another virtual server: shown by its id, so it can be taken out
  const unknown = groups ? chosen.filter((id) => !groups.some((g) => String(g.sgid) === id)) : [];
  const box = (id: string, name: string) => (
    <label key={id} className="flex items-center gap-2 text-sm cursor-pointer min-w-0">
      <Checkbox checked={chosen.includes(id)} onCheckedChange={() => toggle(id)} />
      <span className="truncate">{name}</span>
    </label>
  );

  return (
    <div role="group" aria-labelledby="bot-exempt-groups">
      <Label className="text-xs" id="bot-exempt-groups">{t('pages.musicBots.botsTab.exemptGroupsLabel')}</Label>
      <p className="text-[11px] text-muted-foreground mt-1">{t('pages.musicBots.botsTab.exemptGroupsHint')}</p>
      {!hasWebQuery ? <p className="text-[11px] text-amber-800 dark:text-amber-500 mt-1">{t('pages.musicBots.botsTab.exemptGroupsNeedWebQuery')}</p>
        : error && !groups ? <LoadError error={error} />
        : !groups ? <p className="text-sm text-muted-foreground mt-1.5">{t('common.loading')}</p>
        : groups.length + unknown.length === 0 ? <p className="text-sm text-muted-foreground mt-1.5">{t('pages.musicBots.shared.noServerGroupsFound')}</p>
        : (
          <div className="mt-1.5 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 max-h-40 overflow-y-auto">
            {groups.map((g) => box(String(g.sgid), g.name))}
            {unknown.map((id) => box(id, t('pages.musicBots.botsTab.exemptGroupUnknown', { id })))}
          </div>
        )}
    </div>
  );
}
