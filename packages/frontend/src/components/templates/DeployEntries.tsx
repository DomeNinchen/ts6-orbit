import { useRef, useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Plus, Trash2 } from 'lucide-react';
import type { PackageSource } from '@ts6/common';
import { flowLibraryApi } from '@/api/bots.api';
import { objectLibraryApi } from '@/api/library.api';
import { musicBotsApi } from '@/api/music.api';
import { MusicBotDialog } from '@/components/bots/MusicBotDialog';
import { TickGroup, withTicks } from '@/components/shared/TickGroup';
import { Button } from '@/components/ui/button';
import { TEMPLATE_LABELS } from '@/lib/template-tabs';

/** As the tabs of the library load them. */
const LISTS = [
  ...(['serverGroup', 'channelGroup', 'channel'] as const).map((kind) => ({ kind, queryKey: ['object-library', kind], queryFn: () => objectLibraryApi.list(kind) })),
  { kind: 'musicBot' as const, queryKey: ['music-bot-templates'], queryFn: musicBotsApi.templates },
  { kind: 'flow' as const, queryKey: ['flow-library'], queryFn: flowLibraryApi.list },
];
/** The backend takes no more. */
const NEW_BOTS_MAX = 100;

type NewBot = Record<string, unknown> & { name: string };
export interface FreeChoice { ticked: ReadonlySet<string>; newMusicBots: NewBot[] }

/** What a deploy without a package consists of: entries of the library and new music bots. `onShow` gets it when the choice is made. */
export function DeployEntries({ choice: { ticked, newMusicBots }, onChange, onShow }: { choice: FreeChoice; onChange: (choice: FreeChoice) => void; onShow: (source: PackageSource) => void }) {
  const { t } = useTranslation();
  const lists = useQueries({ queries: LISTS.map(({ queryKey, queryFn }) => ({ queryKey, queryFn })) });
  const [adding, setAdding] = useState(false);
  const newBot = useRef<HTMLButtonElement>(null);

  const chosen = LISTS.flatMap(({ kind }, i) => (lists[i].data ?? []).filter((e) => ticked.has(String(e.id))).map((e) => ({ id: e.id, name: e.name, same: `${kind}:${e.name}` })));
  const twice = chosen.filter((e, i) => chosen.findIndex((other) => other.same === e.same) < i);
  const show = () => onShow({
    ...(chosen.length > 0 ? { entryIds: chosen.map((e) => e.id) } : {}),
    ...(newMusicBots.length > 0 ? { newMusicBots } : {}),
  });

  return (
    <>
      {lists.every((l) => l.data?.length === 0) && <p className="text-xs text-muted-foreground">{t('pages.templates.deploy.source.empty')}</p>}
      {lists.some((l) => l.isLoading) && <p className="text-xs text-muted-foreground">{t('common.loading')}</p>}
      <div className="max-h-80 space-y-3 overflow-y-auto" data-testid="deploy-entries">
        {LISTS.map(({ kind }, i) => {
          const { data, error } = lists[i];
          const name = t(TEMPLATE_LABELS[kind]);
          return (data?.length || (error && !data)) ? (
            <TickGroup key={kind} name={name} allLabel={`${t('common.selectAll')}: ${name}`} error={data ? null : error} ticked={ticked}
              items={(data ?? []).map((e) => ({ key: String(e.id), name: `${e.name} v${e.version}`, hint: e.description }))}
              onTick={(keys, on) => onChange({ ticked: withTicks(ticked, keys, on), newMusicBots })} />
          ) : null;
        })}
      </div>
      {twice.length > 0 && <p className="text-xs text-amber-800 dark:text-amber-500 break-words" role="status">{t('pages.templates.deploy.source.twice', { names: twice.map((e) => e.name).join(', ') })}</p>}
      {newMusicBots.length > 0 && (
        <ul className="space-y-1 text-sm">
          {newMusicBots.map((bot, at) => {
            const label = t('pages.templates.packages.editor.remove', { name: bot.name });
            return (
              // Two may have the same name.
              <li key={`${at}:${bot.name}`} className="flex items-center gap-1">
                <span className="min-w-0 break-words">{t('pages.templates.deploy.source.newBotRow', { name: bot.name })}</span>
                <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0 text-destructive hover:text-destructive" title={label} aria-label={label}
                  onClick={() => { newBot.current?.focus(); onChange({ ticked, newMusicBots: newMusicBots.filter((_b, i) => i !== at) }); }}>
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">{t('pages.templates.deploy.source.newBotHint')}</p>
      <div className="flex flex-wrap gap-2">
        <Button ref={newBot} variant="outline" onClick={() => setAdding(true)} disabled={newMusicBots.length >= NEW_BOTS_MAX} data-testid="deploy-new-bot">
          <Plus className="h-4 w-4 mr-1" /> {t('pages.templates.deploy.source.newBot')}
        </Button>
        <Button onClick={show} disabled={chosen.length + newMusicBots.length === 0} data-testid="deploy-compose">{t('pages.templates.deploy.source.show')}</Button>
      </div>
      {adding && <MusicBotDialog onClose={() => setAdding(false)} onSubmit={(bot) => { onChange({ ticked, newMusicBots: [...newMusicBots, bot] }); setAdding(false); }} />}
    </>
  );
}
