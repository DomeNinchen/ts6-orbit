import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useTranslation } from 'react-i18next';
import type { ClientDbProfile } from '@ts6/common';
import { Ban as BanIcon, Copy, FolderOpen, ImageOff, Trash2 } from 'lucide-react';
import { copy } from '@/lib/copy';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { UncheckedBans } from '@/components/shared/UncheckedBans';
import { ClientAvatar } from '@/components/clients/ClientAvatar';
import { DeleteAvatarDialog, type AvatarOwner } from '@/components/clients/DeleteAvatarDialog';
import { useAvatars } from '@/hooks/use-avatars';
import { useBanCheck } from '@/hooks/use-ban-check';
import { useClientDbDetails } from '@/hooks/use-client-database';
import { useAuthStore } from '@/stores/auth.store';
import { errorReason } from '@/lib/ts-errors';
import { formatBytes } from '@/lib/utils';
import { formatDateTime } from './format';

interface ClientDbDetailDialogProps {
  /** The profile to show; the dialog is open while this is set. */
  cldbid: number | null;
  channels: any[];
  channelGroups: any[];
  onClose: () => void;
  /** Without these the footer leaves out ban and delete (the channel tree has its own ban). */
  onBan?: (profile: ClientDbProfile) => void;
  onDelete?: (profile: ClientDbProfile) => void;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-sm break-words">{children}</dd>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

export function ClientDbDetailDialog({ cldbid, channels, channelGroups, onClose, onBan, onDelete }: ClientDbDetailDialogProps) {
  const { t } = useTranslation();
  const { data, isLoading, isError, error } = useClientDbDetails(cldbid);
  const canSeeFile = useAuthStore((s) => s.can('moderation.view'));
  const canAvatars = useAuthStore((s) => s.can('clients.avatars'));
  const avatars = useAvatars();
  const [avatarOwner, setAvatarOwner] = useState<AvatarOwner | null>(null);

  const { matchesOf, unchecked: uncheckedBans, untried: untriedBans, error: bansError } = useBanCheck(useMemo(() => (data ? [data.profile] : []), [data]));
  const banMatches = data && matchesOf(data.profile);
  const channelName = (cid: number) => channels.find((ch: any) => Number(ch.cid) === cid)?.channel_name ?? `#${cid}`;
  const groupName = (cgid: number) => channelGroups.find((g: any) => Number(g.cgid) === cgid)?.name ?? `#${cgid}`;
  const unavailable = <span className="text-sm text-muted-foreground">{t('pages.clientDatabase.detail.unavailable')}</span>;
  const none = <span className="text-sm text-muted-foreground">{t('common.none')}</span>;

  const profile = data?.profile;

  return (
    <Dialog open={cldbid !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2 pr-6">
            <span className="break-all">{profile?.nickname || t('pages.clientDatabase.detail.title')}</span>
            {data?.online && <Badge variant="success">{t('common.online')}</Badge>}
            {!!banMatches?.length && <Badge variant="destructive">{t('pages.clientDatabase.detail.banned')}</Badge>}
          </DialogTitle>
          <DialogDescription>{t('pages.clientDatabase.detail.subtitle', { id: cldbid })}</DialogDescription>
        </DialogHeader>

        {isLoading && <LoadingSpinner className="py-8" />}
        {isError && (
          <p className="text-sm text-destructive">{errorReason(error, t)}</p>
        )}

        {data && profile && (
          <div className="space-y-5">
            <Section title={t('pages.clientDatabase.detail.identity')}>
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3">
                <Field label={t('pages.clientDatabase.columns.dbId')}><span className="font-mono-data">{profile.cldbid}</span></Field>
                <Field label={t('pages.clientDatabase.columns.uid')}>
                  <span className="inline-flex items-start gap-1">
                    <span className="font-mono-data text-xs break-all">{profile.uid || '-'}</span>
                    {profile.uid && (
                      <Button variant="ghost" size="icon" className="h-5 w-5 shrink-0" onClick={() => copy(profile.uid)} aria-label={t('common.copy')}>
                        <Copy className="h-3 w-3" />
                      </Button>
                    )}
                  </span>
                </Field>
                <Field label={t('pages.clientDatabase.detail.firstSeen')}>{formatDateTime(profile.created)}</Field>
                <Field label={t('pages.clientDatabase.columns.lastSeen')}>{formatDateTime(profile.lastConnected)}</Field>
                <Field label={t('pages.clientDatabase.columns.connections')}><span className="font-mono-data">{profile.totalConnections}</span></Field>
                <Field label={t('pages.clientDatabase.columns.lastIp')}><span className="font-mono-data">{profile.lastIp || '-'}</span></Field>
                <Field label={t('pages.clientDatabase.columns.description')}>{profile.description || '-'}</Field>
                <Field label={t('pages.clientDatabase.detail.avatar')}>
                  {avatars?.[profile.uid] ? (
                    <span className="flex flex-wrap items-center gap-2">
                      <ClientAvatar uid={profile.uid} name={profile.nickname} size={64} alt={t('components.clientAvatar.alt', { name: profile.nickname })} />
                      {canAvatars && (
                        <Button variant="outline" size="sm" onClick={() => setAvatarOwner({ cldbid: profile.cldbid, uid: profile.uid, name: profile.nickname || `#${profile.cldbid}` })}>
                          <ImageOff className="mr-1 h-4 w-4" /> {t('components.clientAvatar.delete')}
                        </Button>
                      )}
                    </span>
                  ) : data.avatarHash ? t('common.yes') : t('common.no')}
                </Field>
                <Field label={t('pages.clientDatabase.columns.clientVersion')}>
                  {profile.client ? (profile.client.version || '-') : t('pages.clientDatabase.detail.clientNotRecorded')}
                </Field>
                <Field label={t('pages.clientDatabase.columns.clientPlatform')}>
                  {profile.client ? (profile.client.platform || '-') : t('pages.clientDatabase.detail.clientNotRecorded')}
                </Field>
              </dl>
              {profile.client === null && (
                <p className="text-xs text-muted-foreground">{t('pages.clientDatabase.detail.clientNotRecordedHint')}</p>
              )}
              {profile.client?.seenAt != null && (
                <p className="text-xs text-muted-foreground">
                  {t('pages.clientDatabase.detail.clientSeenAt', { date: formatDateTime(profile.client.seenAt) })}
                </p>
              )}
              {data.online && (
                <p className="text-sm text-muted-foreground">
                  {t('pages.clientDatabase.detail.onlineIn', { clid: data.online.clid, channel: channelName(data.online.cid) })}
                </p>
              )}
            </Section>

            <Section title={t('pages.clientDatabase.detail.traffic')}>
              <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-6 gap-y-3">
                <Field label={t('pages.clientDatabase.detail.monthUp')}><span className="font-mono-data">{formatBytes(data.traffic.monthUp)}</span></Field>
                <Field label={t('pages.clientDatabase.detail.monthDown')}><span className="font-mono-data">{formatBytes(data.traffic.monthDown)}</span></Field>
                <Field label={t('pages.clientDatabase.detail.totalUp')}><span className="font-mono-data">{formatBytes(data.traffic.totalUp)}</span></Field>
                <Field label={t('pages.clientDatabase.detail.totalDown')}><span className="font-mono-data">{formatBytes(data.traffic.totalDown)}</span></Field>
              </dl>
            </Section>

            <Section title={t('pages.clientDatabase.detail.serverGroups')}>
              {data.unavailable.includes('serverGroups') ? unavailable : data.serverGroups.length === 0 ? none : (
                <div className="flex flex-wrap gap-1.5">
                  {data.serverGroups.map((g) => <Badge key={g.sgid} variant="secondary">{g.name}</Badge>)}
                </div>
              )}
            </Section>

            <Section title={t('pages.clientDatabase.detail.channelGroups')}>
              {data.unavailable.includes('channelGroups') ? unavailable : data.channelGroups.length === 0 ? none : (
                <ul className="space-y-1 text-sm">
                  {data.channelGroups.map((g) => (
                    <li key={`${g.cid}-${g.cgid}`} className="flex items-center gap-2">
                      <span>{channelName(g.cid)}</span>
                      <span className="text-muted-foreground">&rarr;</span>
                      <Badge variant="secondary">{groupName(g.cgid)}</Badge>
                    </li>
                  ))}
                </ul>
              )}
            </Section>

            <Section title={t('pages.clientDatabase.detail.customInfo')}>
              {data.unavailable.includes('custom') ? unavailable : data.custom.length === 0 ? none : (
                <ul className="space-y-1 text-sm font-mono-data">
                  {data.custom.map((entry, i) => (
                    <li key={`${entry.ident}-${i}`} className="break-all"><span className="text-muted-foreground">{entry.ident}</span> = {entry.value}</li>
                  ))}
                </ul>
              )}
            </Section>

            <Section title={t('pages.clientDatabase.detail.bans')}>
              {bansError && <p className="text-sm text-destructive">{errorReason(bansError, t)}</p>}
              {!bansError && !banMatches && <span className="text-sm text-muted-foreground">{t('common.loading')}</span>}
              <UncheckedBans bans={uncheckedBans} untried={untriedBans} />
              {banMatches?.length === 0 && uncheckedBans.length === 0 && untriedBans === 0 && (
                <span className="text-sm text-muted-foreground">{t('pages.clientDatabase.detail.noBans')}</span>
              )}
              {!!banMatches?.length && (
                <ul className="space-y-2">
                  {banMatches.map((rule) => (
                    <li key={rule.banid} className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs space-y-0.5">
                      <div className="font-medium">
                        {t('pages.clientDatabase.detail.banRule', { id: rule.banid })}
                        {' - '}
                        {rule.duration === 0
                          ? t('common.duration.permanent')
                          : t('pages.clientDatabase.detail.banUntil', { date: formatDateTime(rule.created + rule.duration) })}
                      </div>
                      {rule.uid && <div className="font-mono-data break-all">UID: {rule.uid}</div>}
                      {rule.ip && <div className="font-mono-data break-all">IP: {rule.ip}</div>}
                      {rule.name && <div className="font-mono-data break-all">{t('pages.clientDatabase.detail.banName')}: {rule.name}</div>}
                      {rule.reason && <div className="text-muted-foreground">{t('pages.bans.reason')}: {rule.reason}</div>}
                    </li>
                  ))}
                </ul>
              )}
            </Section>
          </div>
        )}

        <DialogFooter className="gap-2">
          {canSeeFile && profile?.uid && (
            <Button asChild variant="outline"><Link to={`/moderation?uid=${encodeURIComponent(profile.uid)}`}><FolderOpen className="h-4 w-4 mr-1" /> {t('pages.moderation.file')}</Link></Button>
          )}
          {profile && onBan && onDelete && (
            <>
              <Button variant="outline" className="text-destructive hover:text-destructive" onClick={() => onBan(profile)}>
                <BanIcon className="h-4 w-4 mr-1" /> {t('pages.clientDatabase.actions.ban')}
              </Button>
              <Button variant="outline" className="text-destructive hover:text-destructive" disabled={!!data?.online} onClick={() => onDelete(profile)}>
                <Trash2 className="h-4 w-4 mr-1" /> {t('pages.clientDatabase.actions.delete')}
              </Button>
            </>
          )}
          <Button variant="outline" onClick={onClose}>{t('common.close')}</Button>
        </DialogFooter>
        <DeleteAvatarDialog owner={avatarOwner} onClose={() => setAvatarOwner(null)} />
      </DialogContent>
    </Dialog>
  );
}
