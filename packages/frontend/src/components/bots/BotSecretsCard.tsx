import { useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { AlertTriangle, KeyRound, Pencil, Plus, Trash2 } from 'lucide-react';
import { normalizeSecretHost, SECRET_NAME_PATTERN, type BotSecretInfo } from '@ts6/common';
import { botSecretsApi } from '@/api/bot-secrets.api';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { UserName } from '@/components/shared/UserAvatar';
import { LoadError, LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { timeAgo } from '@/lib/utils';
import { errorReason } from '@/lib/ts-errors';

type Draft = { id?: number; name: string; secret: string; hosts: string; description: string };

const hostList = (text: string) => text.split(/[,\s]+/).filter(Boolean);

/**
 * Secrets of the selected virtual server ({{secret.name}}): API keys and tokens that HTTP Request and
 * Webhook nodes send, only to the hosts set here. A value is entered once and never shown again.
 */
export function BotSecretsCard({ configId, sid }: { configId: number; sid: number }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const key = ['bot-secrets', configId, sid];
  const { data, isLoading, error } = useQuery({ queryKey: key, queryFn: () => botSecretsApi.list(configId, sid) });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState<BotSecretInfo | null>(null);

  const failed = (err: any) => toast.error(t('pages.botList.secrets.saveFailed'), { description: errorReason(err, t) });
  const save = useMutation({
    mutationFn: (d: Draft) => d.id
      ? botSecretsApi.update(configId, sid, d.id, { ...(d.secret ? { secret: d.secret } : {}), allowedHosts: hostList(d.hosts), description: d.description })
      : botSecretsApi.create(configId, sid, { name: d.name.trim(), secret: d.secret, allowedHosts: hostList(d.hosts), description: d.description }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: key }); setDraft(null); toast.success(t('pages.botList.secrets.saved')); },
    onError: failed,
  });
  const remove = useMutation({
    mutationFn: (id: number) => botSecretsApi.remove(configId, sid, id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: key }); setDeleting(null); toast.success(t('pages.botList.secrets.deleted')); },
    onError: failed,
  });

  const hosts = draft ? hostList(draft.hosts) : [];
  const badHost = hosts.find((h) => !normalizeSecretHost(h));
  const valid = !!draft && SECRET_NAME_PATTERN.test(draft.name.trim()) && hosts.length > 0 && !badHost && (!!draft.id || draft.secret !== '');

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="text-sm font-medium flex items-center gap-2"><KeyRound className="h-4 w-4" aria-hidden /> {t('pages.botList.secrets.title', { sid })}</CardTitle>
          <Button size="sm" variant="outline" onClick={() => setDraft({ name: '', secret: '', hosts: '', description: '' })}>
            <Plus className="h-4 w-4 mr-1" /> {t('pages.botList.secrets.add')}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">{t('pages.botList.secrets.description', { example: '{{secret.name}}', interpolation: { escapeValue: false } })}</p>
      </CardHeader>
      <CardContent className="space-y-2">
        {error && !data ? <LoadError error={error} /> : isLoading || !data ? <LoadingSpinner /> : data.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('pages.botList.secrets.empty')}</p>
        ) : (
          <div className="relative overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-muted-foreground text-left">
                <tr>
                  <th className="py-1 pr-3 font-medium">{t('pages.botList.secrets.name')}</th>
                  <th className="py-1 pr-3 font-medium">{t('pages.botList.secrets.hosts')}</th>
                  <th className="py-1 pr-3 font-medium">{t('pages.botList.secrets.usedBy')}</th>
                  <th className="py-1 pr-3 font-medium">{t('pages.botList.secrets.changed')}</th>
                  <th className="py-1"><span className="sr-only">{t('common.actions')}</span></th>
                </tr>
              </thead>
              <tbody>
                {data.map((s) => (
                  <tr key={s.id} className="border-t border-border/50 align-top">
                    <td className="py-1.5 pr-3 font-mono-data">
                      {s.name}
                      {s.unreadable && (
                        <div className="text-[10px] text-destructive font-sans flex items-center gap-1"><AlertTriangle className="h-3 w-3" aria-hidden /> {t('pages.botList.secrets.unreadable')}</div>
                      )}
                      {s.description && <div className="text-[10px] text-muted-foreground font-sans">{s.description}</div>}
                    </td>
                    <td className="py-1.5 pr-3 font-mono-data">{s.allowedHosts.join(', ')}</td>
                    <td className="py-1.5 pr-3">
                      {s.usedBy.length === 0 ? <span className="text-muted-foreground">{t('pages.botList.secrets.unused')}</span>
                        : s.usedBy.map((f, i) => <span key={f.id}>{i > 0 && ', '}<Link className="underline underline-offset-2" to={`/bots/${f.id}`}>{f.name}</Link></span>)}
                    </td>
                    <td className="py-1.5 pr-3 whitespace-nowrap text-muted-foreground">
                      {timeAgo(new Date(s.updatedAt).getTime() / 1000)}{s.updatedBy && <> · <UserName avatar={s.userAvatar} name={s.updatedBy} /></>}
                    </td>
                    <td className="py-1.5 whitespace-nowrap text-right">
                      <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={t('pages.botList.secrets.edit', { name: s.name })} title={t('pages.botList.secrets.edit', { name: s.name })}
                        onClick={() => setDraft({ id: s.id, name: s.name, secret: '', hosts: s.allowedHosts.join(', '), description: s.description ?? '' })}>
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive hover:text-destructive" aria-label={t('pages.botList.secrets.delete', { name: s.name })} title={t('pages.botList.secrets.delete', { name: s.name })}
                        onClick={() => setDeleting(s)}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>

      <Dialog open={!!draft} onOpenChange={(open) => !open && setDraft(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>{draft?.id ? t('pages.botList.secrets.edit', { name: draft.name }) : t('pages.botList.secrets.add')}</DialogTitle></DialogHeader>
          {draft && (
            <div className="space-y-3">
              <div>
                <Label htmlFor="bs-name">{t('pages.botList.secrets.name')}</Label>
                <Input id="bs-name" className="font-mono-data" value={draft.name} disabled={!!draft.id} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                {!draft.id && <p className="text-[10px] text-muted-foreground mt-1">{t('pages.botList.secrets.nameRule')}</p>}
              </div>
              <div>
                <Label htmlFor="bs-value">{draft.id ? t('pages.botList.secrets.newValue') : t('pages.botList.secrets.value')}</Label>
                <Textarea id="bs-value" className="font-mono-data text-xs [-webkit-text-security:disc]" rows={2} autoComplete="off" spellCheck={false}
                  value={draft.secret} onChange={(e) => setDraft({ ...draft, secret: e.target.value })} />
                <p className="text-[10px] text-muted-foreground mt-1">{draft.id ? t('pages.botList.secrets.keepValue') : t('pages.botList.secrets.neverShown')}</p>
              </div>
              <div>
                <Label htmlFor="bs-hosts">{t('pages.botList.secrets.hosts')}</Label>
                <Input id="bs-hosts" className="font-mono-data" placeholder="discord.com" value={draft.hosts} onChange={(e) => setDraft({ ...draft, hosts: e.target.value })}
                  aria-invalid={!!badHost} aria-describedby="bs-hosts-hint" />
                <p id="bs-hosts-hint" className={`text-[10px] mt-1 ${badHost ? 'text-destructive' : 'text-muted-foreground'}`} role={badHost ? 'alert' : undefined}>
                  {badHost ? t('pages.botList.secrets.badHost', { host: badHost }) : t('pages.botList.secrets.hostsHint')}
                </p>
              </div>
              <div>
                <Label htmlFor="bs-desc">{t('pages.botList.secrets.note')}</Label>
                <Input id="bs-desc" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDraft(null)}>{t('common.cancel')}</Button>
            <Button onClick={() => draft && save.mutate(draft)} disabled={!valid || save.isPending}>{t('common.save')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={t('pages.botList.secrets.delete', { name: deleting?.name ?? '' })}
        description={deleting?.usedBy.length
          ? t('pages.botList.secrets.deleteUsed', { flows: deleting.usedBy.map((f) => f.name).join(', ') })
          : t('pages.botList.secrets.deleteConfirm')}
        destructive
        loading={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
      />
    </Card>
  );
}

/** A translated text for the server's refusals about secrets (a reference in a field where it may not stand, a secret that does not exist), else null. */
export function secretErrorMessage(t: (key: string, options?: Record<string, unknown>) => string, err: any): string | null {
  const data = err?.response?.data;
  if (data?.code === 'SECRET_FIELD_NOT_ALLOWED') return t('pages.botList.secrets.fieldNotAllowed', { places: data.details ?? '', example: '{{secret.name}}', interpolation: { escapeValue: false } });
  if (data?.code === 'SECRET_MISSING') return t('pages.botList.secrets.missing', { names: data.details ?? '' });
  return null;
}
