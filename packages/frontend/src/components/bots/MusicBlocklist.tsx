import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Ban, Loader2, Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { MUSIC_BLOCK_KINDS, type MusicBlockKind } from '@ts6/common';
import { musicBlocklistApi } from '@/api/music.api';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { errorReason } from '@/lib/ts-errors';
import { useAuthStore } from '@/stores/auth.store';

const K = 'pages.musicBots.blocklistTab';

/** What the music bots of a connection refuse to play (#704). Everybody who runs them sees it, only an admin changes it. */
export function MusicBlocklist({ configId }: { configId: number }) {
  const { t } = useTranslation();
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  const qc = useQueryClient();
  const queryKey = ['music-blocklist', configId];
  const { data: entries, error } = useQuery({ queryKey, queryFn: () => musicBlocklistApi.list(configId) });
  const refresh = () => qc.invalidateQueries({ queryKey });

  const [kind, setKind] = useState<MusicBlockKind>('word');
  const [value, setValue] = useState('');
  const add = useMutation({
    mutationFn: () => musicBlocklistApi.add(configId, kind, value),
    onSuccess: () => { setValue(''); return refresh(); },
  });
  const remove = useMutation({
    mutationFn: (id: number) => musicBlocklistApi.remove(configId, id),
    // Also after a failure: somebody else may have removed it
    onSettled: refresh,
    onError: (err) => toast.error(t(`${K}.removeFailed`), { description: errorReason(err, t) }),
  });

  return (
    <Card className="card-hero">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium text-muted-foreground flex items-center gap-2">
          <Ban className="h-4 w-4 text-primary" /> {t(`${K}.title`)}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-xs text-muted-foreground">{t(`${K}.hint`)}{!isAdmin && ` ${t(`${K}.adminOnly`)}`}</p>

        {isAdmin && (
          <form className="space-y-1.5" onSubmit={(e) => { e.preventDefault(); if (value.trim() && !add.isPending) add.mutate(); }}>
            <Label className="text-xs" htmlFor="blocklist-value">{t(`${K}.addLabel`)}</Label>
            <div className="flex flex-col sm:flex-row gap-2">
              <Select value={kind} onValueChange={(v) => { setKind(v as MusicBlockKind); add.reset(); }}>
                <SelectTrigger className="sm:w-44" aria-label={t(`${K}.kindLabel`)}><SelectValue /></SelectTrigger>
                <SelectContent>
                  {MUSIC_BLOCK_KINDS.map((k) => <SelectItem key={k} value={k}>{t(`${K}.kind.${k}`)}</SelectItem>)}
                </SelectContent>
              </Select>
              <Input
                id="blocklist-value"
                className="sm:flex-1"
                value={value}
                placeholder={t(`${K}.placeholder.${kind}`)}
                aria-invalid={add.isError}
                aria-describedby="blocklist-value-hint"
                onChange={(e) => { setValue(e.target.value); if (add.isError) add.reset(); }}
              />
              <Button type="submit" disabled={!value.trim() || add.isPending}>
                {add.isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Plus className="h-4 w-4 mr-1" />} {t(`${K}.add`)}
              </Button>
            </div>
            <p id="blocklist-value-hint" role={add.isError ? 'alert' : undefined} className={`text-[11px] ${add.isError ? 'text-destructive' : 'text-muted-foreground'}`}>
              {add.isError ? errorReason(add.error, t) : t(`${K}.kindHint.${kind}`)}
            </p>
          </form>
        )}

        {!entries ? (error ? <LoadError error={error} /> : <p className="text-sm text-muted-foreground">{t('common.loading')}</p>)
        : entries.length === 0 ? <p className="text-sm text-muted-foreground">{t(`${K}.empty`)}</p> : (
          <ul className="divide-y divide-border rounded-md border max-h-72 overflow-y-auto">
            {entries.map((entry) => (
              <li key={entry.id} className="flex items-center gap-2 px-3 py-1.5">
                <Badge variant="outline" className="text-[10px] shrink-0">{t(`${K}.kind.${entry.kind}`)}</Badge>
                <span className="text-sm min-w-0 flex-1 break-all">{entry.value}</span>
                {isAdmin && (
                  <Button
                    variant="ghost" size="icon" className="h-7 w-7 shrink-0"
                    aria-label={t(`${K}.remove`, { value: entry.value })} title={t(`${K}.remove`, { value: entry.value })}
                    disabled={remove.isPending} onClick={() => remove.mutate(entry.id)}
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
