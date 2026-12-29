import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Play, Trash2 } from 'lucide-react';
import type { PortalFavoritePlayed, PortalFavoritesView } from '@ts6/common';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { errorReason } from '@/lib/ts-errors';
import { portalHttp } from '../portal-api';
import { PortalLoading, PortalMessage, PortalPage, usePortalErrorText } from '../ui';

type Favorite = PortalFavoritesView['favorites'][number];

/** "Favorites" (#704): the titles saved in chat with !fav, to play on a music bot of this server or to delete. */
export default function FavoritesPage() {
  const { t } = useTranslation();
  const errorText = usePortalErrorText();
  const [view, setView] = useState<PortalFavoritesView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [botId, setBotId] = useState('');
  const [busy, setBusy] = useState<number | null>(null);
  const [toDelete, setToDelete] = useState<Favorite | null>(null);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);

  const load = () => portalHttp.get('/favorites').then((r) => {
    const next = r.data as PortalFavoritesView;
    setView(next);
    setBotId((id) => (next.bots.some((b) => String(b.id) === id) ? id : String(next.bots[0]?.id ?? '')));
  });
  useEffect(() => { load().catch((err) => setLoadError(errorText(err, 'feature'))); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (favorite: Favorite, action: () => Promise<string>) => {
    setBusy(favorite.id);
    setNote(null);
    try {
      setNote({ text: await action(), error: false });
    } catch (err: any) {
      // A refused or failed title says why; without a code it is about the portal itself
      const data = err?.response?.data;
      setNote({ text: data?.code || err?.response?.status === 502 ? errorReason(err, t) : errorText(err, 'feature'), error: true });
    } finally {
      setBusy(null);
      load().catch(() => { /* the list stays as it was */ });
    }
  };
  const play = (favorite: Favorite) => run(favorite, async () => {
    // The title is downloaded first, which can take longer than the client's default 15 s
    const r = await portalHttp.post(`/favorites/${favorite.id}/play`, { botId: Number(botId) }, { timeout: 120000 });
    const { queued, position } = r.data as PortalFavoritePlayed;
    return t(queued ? 'portal.favorites.queued' : 'portal.favorites.playing', { title: favorite.title, position });
  });
  const remove = (favorite: Favorite) => run(favorite, async () => {
    setToDelete(null);
    await portalHttp.delete(`/favorites/${favorite.id}`);
    return t('portal.favorites.deleted', { title: favorite.title });
  });

  if (loadError) return <PortalMessage>{loadError}</PortalMessage>;
  if (!view) return <PortalLoading />;
  const bot = view.bots.find((b) => String(b.id) === botId);

  return (
    <PortalPage title={t('portal.features.favorites.name')}>
      <div className="space-y-4 text-sm">
        <p className="text-muted-foreground">{t('portal.favorites.intro')}</p>
        {!view.mayPlay && <p className="text-muted-foreground">{t('portal.favorites.mayNotPlay')}</p>}
        {view.mayPlay && view.bots.length === 0 && <p className="text-muted-foreground">{t('portal.favorites.noBots')}</p>}
        {view.bots.length > 0 && (
          <div className="space-y-1.5">
            <Label htmlFor="portal-favorites-bot">{t('portal.favorites.bot')}</Label>
            <Select value={botId} onValueChange={setBotId}>
              <SelectTrigger id="portal-favorites-bot"><SelectValue /></SelectTrigger>
              <SelectContent>
                {view.bots.map((b) => <SelectItem key={b.id} value={String(b.id)}>{b.name}</SelectItem>)}
              </SelectContent>
            </Select>
            <p className="break-words text-xs text-muted-foreground">
              {bot?.nowPlaying ? t('portal.favorites.nowPlaying', { title: bot.nowPlaying }) : t('portal.favorites.idle')}
            </p>
          </div>
        )}
        <p role="status" aria-live="polite" className={note?.error ? 'text-destructive' : 'text-muted-foreground'}>{note?.text ?? ''}</p>
        {view.favorites.length === 0 ? (
          <p className="py-4 text-center text-muted-foreground">{t('portal.favorites.none')}</p>
        ) : (
          <ol className="divide-y divide-border rounded-md border border-border">
            {view.favorites.map((f, i) => (
              <li key={f.id} className="flex items-center gap-3 p-3">
                <span className="w-7 shrink-0 text-right tabular-nums text-muted-foreground">{i + 1}.</span>
                <div className="min-w-0 flex-1">
                  <p className="break-words font-medium">{f.title}</p>
                  {f.artist && <p className="break-words text-xs text-muted-foreground">{f.artist}</p>}
                </div>
                {view.bots.length > 0 && (
                  <Button variant="outline" size="icon" disabled={busy !== null} onClick={() => { void play(f); }}
                    aria-label={t('portal.favorites.play', { title: f.title })} title={t('portal.favorites.play', { title: f.title })}>
                    {busy === f.id ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Play className="h-4 w-4" aria-hidden />}
                  </Button>
                )}
                <Button variant="ghost" size="icon" disabled={busy !== null} onClick={() => setToDelete(f)}
                  aria-label={t('portal.favorites.delete', { title: f.title })} title={t('portal.favorites.delete', { title: f.title })}>
                  <Trash2 className="h-4 w-4" aria-hidden />
                </Button>
              </li>
            ))}
          </ol>
        )}
      </div>
      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(open) => { if (!open) setToDelete(null); }}
        title={t('portal.favorites.deleteTitle')}
        description={t('portal.favorites.deleteText', { title: toDelete?.title })}
        confirmLabel={t('common.delete')}
        destructive
        onConfirm={() => { if (toDelete) void remove(toDelete); }}
      />
    </PortalPage>
  );
}
