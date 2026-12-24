import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import type { TelegramLinkCode } from '@ts6/common';
import { telegramApi } from '@/api/telegram.api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { errorReason } from '@/lib/ts-errors';

const k = 'pages.settings.telegramLink';

/**
 * Settings -> Account: link this manager account to a Telegram account. Shown when the user has a
 * link, or the bot is running and their role may use it.
 */
export function TelegramLinkCard() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [code, setCode] = useState<TelegramLinkCode | null>(null);
  // While a code is open, look for the link the bot makes with it.
  const { data, error } = useQuery({ queryKey: ['telegram-me'], queryFn: telegramApi.me, refetchInterval: code ? 5000 : false });

  const createCode = useMutation({
    mutationFn: telegramApi.createCode,
    onSuccess: setCode,
    onError: (err: any) => toast.error(t(`${k}.codeFailed`), { description: errorReason(err, t) }),
  });
  const unlink = useMutation({
    mutationFn: telegramApi.unlink,
    onSuccess: () => {
      setCode(null);
      void qc.invalidateQueries({ queryKey: ['telegram-me'] });
      toast.success(t(`${k}.unlinked`));
    },
    onError: (err: any) => toast.error(t(`${k}.unlinkFailed`), { description: errorReason(err, t) }),
  });

  if (error && !data) {
    return (
      <Card className="card-hero mt-4 lounge:mt-0">
        <CardHeader><CardTitle className="text-sm font-medium">{t(`${k}.title`)}</CardTitle></CardHeader>
        <CardContent><LoadError error={error} /></CardContent>
      </Card>
    );
  }
  if (!data || (!data.link && !(data.available && data.mayUse))) return null;
  // Once the bot reports the link, the code has done its job.
  const openCode = data.link ? null : code;

  return (
    <Card className="card-hero mt-4 lounge:mt-0">
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle className="text-sm font-medium">{t(`${k}.title`)}</CardTitle>
        <Badge variant={data.link ? 'default' : 'secondary'} className="text-[10px]">
          {data.link ? t(`${k}.linked`) : t(`${k}.notLinked`)}
        </Badge>
      </CardHeader>
      <CardContent className="space-y-3">
        {data.link ? (
          <>
            <p className="text-xs">
              {t(`${k}.linkedTo`, { name: data.link.telegramName + (data.link.telegramUsername ? ` (@${data.link.telegramUsername})` : '') })}
            </p>
            <Button variant="outline" className="text-destructive hover:text-destructive" onClick={() => unlink.mutate()} disabled={unlink.isPending}>
              {t(`${k}.unlink`)}
            </Button>
          </>
        ) : (
          <>
            <p className="text-xs text-muted-foreground">{t(`${k}.description`, { bot: data.botUsername ? `@${data.botUsername}` : 'Telegram' })}</p>
            {openCode ? (
              <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3">
                <div className="font-mono-data text-lg tracking-widest text-center">{openCode.code}</div>
                <p className="text-[11px] text-muted-foreground text-center">
                  {t(`${k}.codeHint`, { command: `/start ${openCode.code}`, time: new Date(openCode.expiresAt).toLocaleTimeString() })}
                </p>
                {openCode.deepLink && (
                  <Button asChild className="w-full">
                    <a href={openCode.deepLink} target="_blank" rel="noopener noreferrer">{t(`${k}.openTelegram`)}</a>
                  </Button>
                )}
              </div>
            ) : (
              <Button onClick={() => createCode.mutate()} disabled={createCode.isPending}>{t(`${k}.createCode`)}</Button>
            )}
          </>
        )}
        <p className="text-[11px] text-muted-foreground">{t(`${k}.privacy`)}</p>
      </CardContent>
    </Card>
  );
}
