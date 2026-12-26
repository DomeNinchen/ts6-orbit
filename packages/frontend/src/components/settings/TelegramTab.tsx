import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Trash2 } from 'lucide-react';
import { TELEGRAM_DEFAULT_API_BASE, type TelegramLinkInfo } from '@ts6/common';
import { telegramApi } from '@/api/telegram.api';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { UserAvatar, UserSentence } from '@/components/shared/UserAvatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { SETTINGS_CARDS } from '@/lib/settings-tabs';
import { errorReason } from '@/lib/ts-errors';

const k = 'pages.settings.telegram';

/**
 * Settings -> Telegram (admin): switch the Telegram bot on, store its token (sent once, never shown
 * again), the API address, how the bot is doing, and the linked Telegram accounts.
 */
export function TelegramTab() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['telegram-settings'],
    queryFn: telegramApi.settings,
    // The status changes on its own while the bot connects.
    refetchInterval: 5000,
  });
  const links = useQuery({ queryKey: ['telegram-links'], queryFn: telegramApi.links });

  const [enabled, setEnabled] = useState(false);
  const [apiBaseUrl, setApiBaseUrl] = useState('');
  const [token, setToken] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [removing, setRemoving] = useState<TelegramLinkInfo | null>(null);

  useEffect(() => {
    if (data && !loaded) {
      setEnabled(data.settings.enabled);
      setApiBaseUrl(data.settings.apiBaseUrl === TELEGRAM_DEFAULT_API_BASE ? '' : data.settings.apiBaseUrl);
      setLoaded(true);
    }
  }, [data, loaded]);

  const save = useMutation({
    mutationFn: (tokenChange?: string | null) => telegramApi.saveSettings({ enabled, apiBaseUrl, token: tokenChange }),
    onSuccess: (view) => {
      qc.setQueryData(['telegram-settings'], view);
      setEnabled(view.settings.enabled);
      setToken('');
      toast.success(t(`${k}.saved`));
    },
    onError: (err: any) => toast.error(t(`${k}.saveFailed`), { description: errorReason(err, t) }),
  });

  const removeLink = useMutation({
    mutationFn: (userId: number) => telegramApi.removeLink(userId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['telegram-links'] });
      setRemoving(null);
      toast.success(t(`${k}.linkRemoved`));
    },
    onError: (err: any) => toast.error(t(`${k}.saveFailed`), { description: errorReason(err, t) }),
  });

  if (isLoading) return <PageLoader />;
  if (isError || !data) return <p className="text-sm text-destructive">{t(`${k}.loadFailed`)} {errorReason(error, t)}</p>;

  const { status, settings } = data;
  const stateVariant = status.state === 'running' ? 'default' : status.state === 'error' ? 'destructive' : 'secondary';

  return (
    <div className={SETTINGS_CARDS}>
      <Card className="card-hero">
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <CardTitle className="text-sm font-medium">{t(`${k}.title`)}</CardTitle>
          <Badge variant={stateVariant} className="text-[10px]">{t(`${k}.state.${status.state}`)}</Badge>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-xs text-muted-foreground">{t(`${k}.description`)}</p>
          {status.state === 'running' && status.botUsername && (
            <p className="text-xs">{t(`${k}.runningAs`, { name: `@${status.botUsername}` })}</p>
          )}
          {status.error && <p className="text-xs text-destructive">{status.error}</p>}

          <div className="flex items-center justify-between gap-4">
            <Label htmlFor="telegram-enabled" className="text-xs">{t(`${k}.enabled`)}</Label>
            <Switch id="telegram-enabled" checked={enabled} onCheckedChange={setEnabled} />
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <Label htmlFor="telegram-token" className="text-xs">{t(`${k}.token`)}</Label>
              <Badge variant={settings.tokenSet ? 'default' : 'secondary'} className="text-[10px]">
                {settings.tokenSet ? t(`${k}.tokenSet`) : t(`${k}.tokenMissing`)}
              </Badge>
            </div>
            <Input
              id="telegram-token"
              type="password"
              autoComplete="off"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={settings.tokenSet ? t(`${k}.tokenReplacePlaceholder`) : t(`${k}.tokenPlaceholder`)}
            />
            <p className="text-[11px] text-muted-foreground">{t(`${k}.tokenHint`)}</p>
          </div>

          <div className="space-y-1">
            <Label htmlFor="telegram-api" className="text-xs">{t(`${k}.apiBaseUrl`)}</Label>
            <Input id="telegram-api" value={apiBaseUrl} onChange={(e) => setApiBaseUrl(e.target.value)} placeholder={TELEGRAM_DEFAULT_API_BASE} />
            <p className="text-[11px] text-muted-foreground">{t(`${k}.apiBaseUrlHint`)}</p>
          </div>

          <p className="text-[11px] text-muted-foreground">{t(`${k}.privacy`)}</p>

          <div className="flex flex-wrap gap-2">
            <Button onClick={() => save.mutate(token.trim() ? token.trim() : undefined)} disabled={save.isPending}>
              {t('common.save')}
            </Button>
            {settings.tokenSet && (
              <Button variant="outline" className="text-destructive hover:text-destructive" disabled={save.isPending}
                onClick={() => { setEnabled(false); telegramApi.saveSettings({ enabled: false, apiBaseUrl, token: null })
                  .then((view) => { qc.setQueryData(['telegram-settings'], view); toast.success(t(`${k}.tokenRemoved`)); })
                  .catch((err: any) => toast.error(t(`${k}.saveFailed`), { description: errorReason(err, t) })); }}>
                {t(`${k}.removeToken`)}
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      <Card className="card-hero">
        <CardHeader>
          <CardTitle className="text-sm font-medium">{t(`${k}.linksTitle`)}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          {links.error && !links.data && <LoadError error={links.error} />}
          {links.data && links.data.length === 0 && <p className="text-xs text-muted-foreground">{t(`${k}.noLinks`)}</p>}
          {links.data?.map((link) => (
            <div key={link.userId} className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-xs">
              {links.data.some((l) => l.userAvatar) && <UserAvatar userId={link.userId} version={link.userAvatar?.version} size={20} />}
              <div className="mr-auto min-w-0">
                <div className="font-medium truncate">{link.username}</div>
                <div className="text-muted-foreground truncate">
                  {link.telegramName}{link.telegramUsername ? ` (@${link.telegramUsername})` : ''} · {new Date(link.createdAt).toLocaleString()}
                </div>
              </div>
              <Button variant="ghost" size="icon" aria-label={t(`${k}.removeLink`)} onClick={() => setRemoving(link)}>
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          ))}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => { if (!open) setRemoving(null); }}
        title={t(`${k}.removeLink`)}
        description={<UserSentence avatar={removing?.userAvatar} name={removing?.username ?? ''} text={(user) => t(`${k}.removeLinkConfirm`, { user })} />}
        confirmLabel={t(`${k}.removeLink`)}
        destructive
        loading={removeLink.isPending}
        onConfirm={() => removing && removeLink.mutate(removing.userId)}
      />
    </div>
  );
}
