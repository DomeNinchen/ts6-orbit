import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Globe, Link2Off, UserRound } from 'lucide-react';
import {
  PORTAL_CHANNEL_EMPTY_DAYS_MAX,
  PORTAL_CODE_MESSAGE_MAX,
  PORTAL_CODE_PLACEHOLDER,
  PORTAL_FEATURES,
  PORTAL_GROUPS_MAX_SELECTED,
  PORTAL_URL_MAX,
  type PortalFeatureRights,
  portalDefaults,
  portalSettingsProblem,
  PORTAL_TICKETS_CLOSED_DAYS_DEFAULT,
  PORTAL_TICKETS_CLOSED_DAYS_MAX,
  portalUrlProblem,
  type PortalLinkEntry,
  type PortalSettings as Settings,
} from '@ts6/common';
import { portalAdminApi } from '@/api/portal.api';
import { useServerStore } from '@/stores/server.store';
import { useChannels } from '@/hooks/use-channels';
import { useChannelGroups, useServerGroups } from '@/hooks/use-groups';
import { orderChannels } from '@/components/client-database/format';
import { errorReason } from '@/lib/ts-errors';
import { formatTempDate } from '@/components/temporary-groups/TemporaryGroups';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { EmptyState } from '@/components/shared/EmptyState';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';

const WIKI_DEPLOYMENT = 'https://github.com/DomeNinchen/ts6-orbit/wiki/Deployment#a-public-self-service-portal';

type ServerGroupRow = { sgid: number; name: string };

/**
 * Ticks for server groups; nothing ticked means "no limit" wherever it is used here. A stored group that
 * TeamSpeak no longer lists (deleted since) stays visible and ticked, so it can be taken out: otherwise
 * the page would look like "no limit" while the backend still requires that group.
 */
function GroupChecklist({ groups, loaded, selected, onChange, label }: {
  groups: ServerGroupRow[];
  loaded: boolean;
  selected: number[];
  onChange: (next: number[]) => void;
  label: string;
}) {
  const { t } = useTranslation();
  const missing: ServerGroupRow[] = loaded
    ? selected.filter((id) => !groups.some((g) => g.sgid === id)).map((id) => ({ sgid: id, name: t('pages.portalSettings.unknownGroup', { id }) }))
    : [];
  return (
    <div role="group" aria-label={label} className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
      {[...groups, ...missing].map((g) => (
        <label key={g.sgid} className="flex min-w-0 items-center gap-2">
          <Checkbox
            checked={selected.includes(g.sgid)}
            onCheckedChange={(v) => onChange(v === true ? [...selected, g.sgid] : selected.filter((x) => x !== g.sgid))}
          />
          <span className="truncate">{g.name}</span>
        </label>
      ))}
    </div>
  );
}

const validMax = (n?: number) => n === undefined || (Number.isInteger(n) && n >= 0 && n <= PORTAL_GROUPS_MAX_SELECTED);

/**
 * The own settings of the function "Groups" (roadmap #30): which groups users may choose and how many at
 * once. Each group shows what speaks against it, read from TeamSpeak with the connection that gives the
 * groups: the default and protected groups cannot be ticked, a group that connection lacks the power for
 * is an error (TeamSpeak would refuse it), a group that grants rights is a warning.
 */
function GroupSelectionSettings({ configId, sid, rights, onChange }: {
  configId: number;
  sid: number;
  rights: PortalFeatureRights;
  onChange: (change: Partial<PortalFeatureRights>) => void;
}) {
  const { t } = useTranslation();
  const checkQ = useQuery({ queryKey: ['portal-group-check', configId, sid], queryFn: () => portalAdminApi.groupCheck(configId, sid) });
  const selectable = rights.selectable ?? [];
  const maxSelected = rights.maxSelected ?? 0;
  const known = checkQ.data ?? [];
  const missing = checkQ.isSuccess ? selectable.filter((id) => !known.some((g) => g.sgid === id)) : [];
  const set = (sgid: number, on: boolean) => onChange({ selectable: on ? [...selectable, sgid] : selectable.filter((x) => x !== sgid) });
  const maxInvalid = !validMax(maxSelected);

  return (
    <div className="space-y-3 border-t border-border pt-3">
      <div>
        <p className="font-medium">{t('pages.portalSettings.groupSelection.title')}</p>
        <p className="text-muted-foreground">{t('pages.portalSettings.groupSelection.hint')}</p>
      </div>
      {checkQ.isLoading ? <p className="text-muted-foreground">{t('common.loading')}</p>
        : checkQ.isError ? <p role="alert" className="text-destructive">{t('pages.portalSettings.groupSelection.checkFailed')} {errorReason(checkQ.error, t)}</p>
          : (
            <ul className="space-y-2" aria-label={t('pages.portalSettings.groupSelection.title')}>
              {known.map((g) => {
                const ticked = selectable.includes(g.sgid);
                const noteId = `portal-group-note-${g.sgid}`;
                const hasNote = !!g.blocked || g.tooPowerful || g.rights.length > 0;
                return (
                  <li key={g.sgid} className="min-w-0">
                    <label className="flex min-w-0 items-center gap-2">
                      <Checkbox checked={ticked} disabled={!!g.blocked && !ticked} onCheckedChange={(v) => set(g.sgid, v === true)}
                        aria-describedby={hasNote ? noteId : undefined} />
                      <span className="truncate">{g.name}</span>
                    </label>
                    <div id={noteId} className="ml-6 space-y-0.5 text-xs">
                      {g.blocked && <p className="text-muted-foreground">{t(`pages.portalSettings.groupSelection.blocked.${g.blocked}`)}</p>}
                      {!g.blocked && g.tooPowerful && <p className="text-destructive">{t('pages.portalSettings.groupSelection.tooPowerful')}</p>}
                      {!g.blocked && g.rights.length > 0 && (
                        <p className="break-words text-amber-800 dark:text-amber-400">
                          {t('pages.portalSettings.groupSelection.rights', { count: g.rights.length, list: g.rights.slice(0, 3).join(', ') + (g.rights.length > 3 ? ', …' : '') })}
                        </p>
                      )}
                    </div>
                  </li>
                );
              })}
              {missing.map((id) => (
                <li key={id}>
                  <label className="flex min-w-0 items-center gap-2">
                    <Checkbox checked onCheckedChange={() => set(id, false)} />
                    <span className="truncate">{t('pages.portalSettings.unknownGroup', { id })}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
      <div className="space-y-1.5">
        <Label htmlFor="portal-groups-max">{t('pages.portalSettings.groupSelection.max')}</Label>
        <Input id="portal-groups-max" type="number" inputMode="numeric" min={0} max={PORTAL_GROUPS_MAX_SELECTED} className="w-28"
          value={Number.isNaN(maxSelected) ? '' : maxSelected} aria-invalid={maxInvalid}
          onChange={(e) => onChange({ maxSelected: e.target.value === '' ? 0 : Number(e.target.value) })} />
        <p className="text-muted-foreground">{t('pages.portalSettings.groupSelection.maxHint')}</p>
        {maxInvalid && <p role="alert" className="text-destructive">{t('pages.portalSettings.groupSelection.maxInvalid', { max: PORTAL_GROUPS_MAX_SELECTED })}</p>}
      </div>
    </div>
  );
}

const validTicketDays = (n = PORTAL_TICKETS_CLOSED_DAYS_DEFAULT) => Number.isInteger(n) && n >= 1 && n <= PORTAL_TICKETS_CLOSED_DAYS_MAX;
const validDays = (n = 0) => Number.isInteger(n) && n >= 0 && n <= PORTAL_CHANNEL_EMPTY_DAYS_MAX;

/** The own settings of the function "Own channel" (#706): below which channel, with which channel group, and how long an empty one stays. */
function OwnChannelSettings({ rights, onChange }: { rights: PortalFeatureRights; onChange: (change: Partial<PortalFeatureRights>) => void }) {
  const { t } = useTranslation();
  const channelsQ = useChannels();
  const groupsQ = useChannelGroups();
  const days = rights.deleteEmptyDays ?? 0;
  const pickers = [
    {
      id: 'portal-channel-parent', key: 'parentChannelId' as const, query: channelsQ, text: 'parent',
      // Only permanent ones: TeamSpeak allows a permanent channel only below another permanent one (776).
      options: orderChannels((Array.isArray(channelsQ.data) ? channelsQ.data : []).filter((ch: any) => String(ch.channel_flag_permanent) === '1')).map((ch) => ({ id: ch.cid, name: `${'\u00a0\u00a0'.repeat(ch.depth)}${ch.name}` })),
    },
    {
      id: 'portal-channel-group', key: 'channelGroupId' as const, query: groupsQ, text: 'group',
      // Regular groups only (type 1); a template cannot be given to anyone.
      options: ((groupsQ.data ?? []) as any[]).filter((g) => String(g.type) === '1').map((g) => ({ id: Number(g.cgid), name: String(g.name) })),
    },
  ];
  return (
    <div className="space-y-4 border-t border-border pt-3">
      {pickers.map(({ id, key, query, text, options }) => {
        const value = rights[key] ?? 0;
        // Deleted in TeamSpeak since: said so, not an empty field.
        const gone = value > 0 && query.isSuccess && !options.some((o) => o.id === value);
        const temporary = gone && key === 'parentChannelId' && ((channelsQ.data ?? []) as any[]).find((ch) => Number(ch.cid) === value);
        return (
          <div key={key} className="space-y-1.5">
            <Label htmlFor={id}>{t(`pages.portalSettings.channel.${text}`)}</Label>
            {query.isError && !query.data ? <LoadError error={query.error} /> : (
              <Select value={value ? String(value) : ''} onValueChange={(v) => onChange({ [key]: Number(v) })}>
                <SelectTrigger id={id} className="max-w-md" aria-invalid={!value || gone} aria-describedby={`${id}-hint`}><SelectValue placeholder={t('pages.portalSettings.channel.choose')} /></SelectTrigger>
                <SelectContent>
                  {options.map((o) => <SelectItem key={o.id} value={String(o.id)}>{o.name}</SelectItem>)}
                  {gone && <SelectItem value={String(value)}>{temporary ? t('pages.portalSettings.channel.notPermanent', { name: temporary.channel_name }) : t('pages.portalSettings.channel.gone', { id: value })}</SelectItem>}
                </SelectContent>
              </Select>
            )}
            <p id={`${id}-hint`} className="text-muted-foreground">{t(`pages.portalSettings.channel.${text}Hint`)}</p>
            {!value && <p role="alert" className="text-destructive">{t('pages.portalSettings.channel.required')}</p>}
          </div>
        );
      })}
      <div className="space-y-1.5">
        <Label htmlFor="portal-channel-days">{t('pages.portalSettings.channel.days')}</Label>
        <Input id="portal-channel-days" type="number" inputMode="numeric" min={0} max={PORTAL_CHANNEL_EMPTY_DAYS_MAX} className="w-28" value={days} aria-invalid={!validDays(days)} aria-describedby="portal-channel-days-hint"
          onChange={(e) => onChange({ deleteEmptyDays: e.target.value === '' ? 0 : Number(e.target.value) })} />
        <p id="portal-channel-days-hint" className="text-muted-foreground">{t('pages.portalSettings.channel.daysHint')}</p>
        {!validDays(days) && <p role="alert" className="text-destructive">{t('pages.portalSettings.groupSelection.maxInvalid', { max: PORTAL_CHANNEL_EMPTY_DAYS_MAX })}</p>}
      </div>
    </div>
  );
}

// Admin page of the self-service portal (roadmap #28/#29) for the selected virtual server.
export default function PortalSettings() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const settingsQ = useQuery({ queryKey: ['portal-settings', c, s], queryFn: () => portalAdminApi.settings(c!, s!), enabled: !!c && !!s });
  const linksQ = useQuery({ queryKey: ['portal-links', c, s], queryFn: () => portalAdminApi.links(c!, s!), enabled: !!c && !!s });
  const groupsQ = useServerGroups();
  const [draft, setDraft] = useState<Settings>(portalDefaults);
  const [unlink, setUnlink] = useState<PortalLinkEntry | null>(null);
  useEffect(() => { if (settingsQ.data) setDraft(settingsQ.data); }, [settingsQ.data]);

  const onError = (err: unknown) => toast.error(errorReason(err, t));
  const save = useMutation({
    mutationFn: (body: Settings) => portalAdminApi.save(c!, s!, body),
    onSuccess: (saved) => { qc.setQueryData(['portal-settings', c, s], saved); toast.success(t('pages.portalSettings.saved')); },
    onError,
  });
  const remove = useMutation({
    mutationFn: (id: number) => portalAdminApi.unlink(c!, s!, id),
    onSuccess: () => { setUnlink(null); qc.invalidateQueries({ queryKey: ['portal-links', c, s] }); toast.success(t('pages.portalSettings.unlinked')); },
    onError,
  });

  if (settingsQ.isLoading) return <PageLoader />;
  if (settingsQ.error && !settingsQ.data) return <LoadError error={settingsQ.error} />;
  // Regular server groups only (type 1); templates and query groups cannot hold a portal user.
  const groups: ServerGroupRow[] = ((groupsQ.data ?? []) as any[])
    .filter((g) => String(g.type) === '1')
    .map((g) => ({ sgid: Number(g.sgid), name: String(g.name) }));
  const messageMissingCode = !draft.codeMessage.includes(PORTAL_CODE_PLACEHOLDER);
  const privacyUrlProblem = portalUrlProblem(draft.privacyUrl);
  const imprintUrlProblem = portalUrlProblem(draft.imprintUrl);
  const invalid = !!portalSettingsProblem(draft);
  const dirty = JSON.stringify(draft) !== JSON.stringify(settingsQ.data ?? portalDefaults());
  const portalUrl = `${window.location.origin}/portal`;
  const setFeature = (id: string, change: Partial<PortalFeatureRights>) =>
    setDraft((d) => {
      const current = (d.features[id] as typeof d.features[string] | undefined) ?? { enabled: false, groups: [] };
      return { ...d, features: { ...d.features, [id]: { ...current, ...change } } };
    });

  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold">{t('nav.items.portal')}</h1>
      <p className="max-w-3xl text-sm text-muted-foreground">{t('pages.portalSettings.intro')}</p>

      <Card>
        <CardHeader className="pb-3"><CardTitle className="text-base">{t('pages.portalSettings.settingsTitle')}</CardTitle></CardHeader>
        <CardContent className="space-y-5 text-sm">
          <div className="flex items-center gap-3">
            <Switch id="portal-enabled" checked={draft.enabled} onCheckedChange={(v) => setDraft((d) => ({ ...d, enabled: v }))} />
            <Label htmlFor="portal-enabled">{t('pages.portalSettings.enabled')}</Label>
          </div>
          <p className="text-muted-foreground">
            {t('pages.portalSettings.address')} <code className="break-all font-mono text-xs text-foreground">{portalUrl}</code>
          </p>
          {/* Hosting (stage 2, his decision 6): what being public means for the setup in front of the manager. */}
          <div role="note" className="flex gap-2.5 rounded-md border border-border bg-muted/40 p-3 text-muted-foreground">
            <Globe className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
            <div className="space-y-1">
              <p className="font-medium text-foreground">{t('pages.portalSettings.hosting.title')}</p>
              <p>{t('pages.portalSettings.hosting.public')}</p>
              <p>{t('pages.portalSettings.hosting.proxy')}</p>
              <p>
                {t('pages.portalSettings.hosting.private')}{' '}
                <a href={WIKI_DEPLOYMENT} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-4">
                  {t('pages.portalSettings.hosting.wiki')}
                </a>
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <Label>{t('pages.portalSettings.groups')}</Label>
            <p className="text-muted-foreground">{t('pages.portalSettings.groupsHint')}</p>
            {groupsQ.error && !groupsQ.data ? <LoadError error={groupsQ.error} /> : (
              <GroupChecklist groups={groups} loaded={groupsQ.isSuccess} selected={draft.allowedGroups} label={t('pages.portalSettings.groups')}
                onChange={(next) => setDraft((d) => ({ ...d, allowedGroups: next }))} />
            )}
          </div>

          <div className="space-y-2">
            <Label htmlFor="portal-message">{t('pages.portalSettings.message')}</Label>
            <Textarea id="portal-message" rows={3} maxLength={PORTAL_CODE_MESSAGE_MAX} value={draft.codeMessage}
              onChange={(e) => setDraft((d) => ({ ...d, codeMessage: e.target.value }))} />
            <p className="text-muted-foreground">{t('pages.portalSettings.messageHint', { placeholder: PORTAL_CODE_PLACEHOLDER })}</p>
            {messageMissingCode && <p role="alert" className="text-destructive">{t('pages.portalSettings.messageMissingCode', { placeholder: PORTAL_CODE_PLACEHOLDER })}</p>}
            <Button size="sm" variant="outline" onClick={() => setDraft((d) => ({ ...d, codeMessage: portalDefaults().codeMessage }))}>
              {t('pages.portalSettings.defaultMessage')}
            </Button>
          </div>

          {/* Operator links (his decision 5), shown at the foot of every portal page. */}
          <div className="space-y-3">
            <div>
              <p className="font-medium">{t('pages.portalSettings.legal.title')}</p>
              <p className="text-muted-foreground">{t('pages.portalSettings.legal.hint')}</p>
            </div>
            {([
              ['privacyUrl', 'portal-privacy-url', t('pages.portalSettings.legal.privacy'), privacyUrlProblem],
              ['imprintUrl', 'portal-imprint-url', t('pages.portalSettings.legal.imprint'), imprintUrlProblem],
            ] as const).map(([key, id, label, problem]) => (
              <div key={key} className="space-y-1.5">
                <Label htmlFor={id}>{label}</Label>
                <Input id={id} type="url" inputMode="url" placeholder="https://" maxLength={PORTAL_URL_MAX} value={draft[key]}
                  aria-invalid={!!problem} onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value.trim() }))} />
                {problem && <p role="alert" className="text-destructive">{t('pages.portalSettings.legal.invalid')}</p>}
              </div>
            ))}
          </div>

          {/* The portal's functions and who may use them (stage 2, his decision 1). */}
          <div className="space-y-3">
            <div>
              <p className="font-medium">{t('pages.portalSettings.features.title')}</p>
              <p className="text-muted-foreground">{t('pages.portalSettings.features.hint')}</p>
            </div>
            <ul className="divide-y divide-border rounded-md border border-border">
              {PORTAL_FEATURES.map((feature) => {
                const rights = draft.features[feature.id] ?? { enabled: false, groups: [] };
                return (
                  <li key={feature.id} className="space-y-3 p-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p id={`portal-feature-name-${feature.id}`} className="font-medium">{t(`portal.features.${feature.id}.name`)}</p>
                        <p className="text-muted-foreground">{t(`portal.features.${feature.id}.description`)}</p>
                      </div>
                      {feature.alwaysOn
                        ? <Badge variant="secondary">{t('pages.portalSettings.features.alwaysOn')}</Badge>
                        : (
                          <div className="flex items-center gap-2">
                            {/* Named by the function and "On", not "On" alone: every function's switch reads the same otherwise. */}
                            <Switch id={`portal-feature-${feature.id}`} checked={rights.enabled} onCheckedChange={(v) => setFeature(feature.id, {
                              enabled: v,
                              // Switched off, its fields are hidden: a wrong number in one must not block saving.
                              ...(!v && !validMax(rights.maxSelected) ? { maxSelected: 0 } : {}),
                              ...(!v && !validDays(rights.deleteEmptyDays) ? { deleteEmptyDays: 0 } : {}),
                              ...(!v && !validTicketDays(rights.deleteClosedDays) ? { deleteClosedDays: PORTAL_TICKETS_CLOSED_DAYS_DEFAULT } : {}),
                            })}
                              aria-labelledby={`portal-feature-name-${feature.id} portal-feature-on-${feature.id}`} />
                            <Label id={`portal-feature-on-${feature.id}`} htmlFor={`portal-feature-${feature.id}`}>{t('pages.portalSettings.features.on')}</Label>
                          </div>
                        )}
                    </div>
                    {!feature.alwaysOn && rights.enabled && (
                      <div className="space-y-2">
                        <p className="text-muted-foreground">{t('pages.portalSettings.features.groupsHint')}</p>
                        <GroupChecklist groups={groups} loaded={groupsQ.isSuccess} selected={rights.groups} label={t(`portal.features.${feature.id}.name`)}
                          onChange={(next) => setFeature(feature.id, { groups: next })} />
                      </div>
                    )}
                    {feature.id === 'groups' && rights.enabled && (
                      <GroupSelectionSettings configId={c!} sid={s!} rights={rights} onChange={(change) => setFeature(feature.id, change)} />
                    )}
                    {feature.id === 'channel' && rights.enabled && (
                      <OwnChannelSettings rights={rights} onChange={(change) => setFeature(feature.id, change)} />
                    )}
                    {feature.id === 'tickets' && rights.enabled && (
                      <div className="space-y-1.5 border-t border-border pt-3">
                        <p className="text-muted-foreground">{t('pages.portalSettings.tickets.where')}</p>
                        <Label htmlFor="portal-tickets-days">{t('pages.portalSettings.tickets.days')}</Label>
                        <Input id="portal-tickets-days" type="number" inputMode="numeric" min={1} max={PORTAL_TICKETS_CLOSED_DAYS_MAX} className="w-28"
                          value={(rights.deleteClosedDays ?? PORTAL_TICKETS_CLOSED_DAYS_DEFAULT) || ''} aria-invalid={!validTicketDays(rights.deleteClosedDays)} aria-describedby="portal-tickets-days-hint"
                          onChange={(e) => setFeature(feature.id, { deleteClosedDays: Number(e.target.value) })} />
                        <p id="portal-tickets-days-hint" className="text-muted-foreground">{t('pages.portalSettings.tickets.daysHint')}</p>
                        {!validTicketDays(rights.deleteClosedDays) && <p role="alert" className="text-destructive">{t('pages.portalSettings.tickets.daysInvalid', { max: PORTAL_TICKETS_CLOSED_DAYS_MAX })}</p>}
                      </div>
                    )}
                    {(feature.id === 'reports' || feature.id === 'warnings') && rights.enabled && (
                      <p className="border-t border-border pt-3 text-muted-foreground">{t(`pages.portalSettings.${feature.id}.hint`)}</p>
                    )}
                    {feature.id === 'rank' && rights.enabled && (
                      // His decision 8: off by default; switching it on shows nicknames to everyone who may open the function.
                      <div className="flex items-start gap-3">
                        <Switch id="portal-rank-leaderboard" checked={rights.leaderboard === true} onCheckedChange={(v) => setFeature(feature.id, { leaderboard: v })}
                          aria-describedby="portal-rank-leaderboard-hint" />
                        <div>
                          <Label htmlFor="portal-rank-leaderboard">{t('pages.portalSettings.rank.leaderboard')}</Label>
                          <p id="portal-rank-leaderboard-hint" className="text-muted-foreground">{t('pages.portalSettings.rank.leaderboardHint')}</p>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            <p className="text-muted-foreground">{t('pages.portalSettings.features.more')}</p>
          </div>

          <Button size="sm" onClick={() => save.mutate(draft)} disabled={!dirty || invalid || save.isPending}>
            {save.isPending ? t('common.saving') : t('common.save')}
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3"><CardTitle className="text-base">{t('pages.portalSettings.linksTitle')}</CardTitle></CardHeader>
        <CardContent className="text-sm">
          {linksQ.error && !linksQ.data ? (
            <LoadError error={linksQ.error} />
          ) : !linksQ.data?.length ? (
            <EmptyState icon={UserRound} title={t('pages.portalSettings.noLinks')} />
          ) : (
            <div className="relative overflow-x-auto">
              {/* relative: the sr-only header label is positioned absolutely and would widen the page on a phone otherwise. */}
              <table className="w-full min-w-[36rem] text-sm">
                <thead>
                  <tr className="text-left text-xs text-muted-foreground">
                    <th className="font-normal">{t('pages.portalSettings.columns.nickname')}</th>
                    <th className="pl-2 font-normal">{t('pages.portalSettings.columns.uid')}</th>
                    <th className="pl-2 font-normal">{t('pages.portalSettings.columns.linked')}</th>
                    <th className="pl-2 font-normal">{t('pages.portalSettings.columns.lastSignIn')}</th>
                    <th className="pl-2 font-normal"><span className="sr-only">{t('pages.portalSettings.unlink')}</span></th>
                  </tr>
                </thead>
                <tbody>
                  {linksQ.data.map((l) => (
                    <tr key={l.id} className="border-t border-border">
                      <td className="max-w-[12rem] truncate py-1.5">{l.nickname}</td>
                      <td className="max-w-[14rem] truncate pl-2 font-mono text-xs" title={l.uid}>{l.uid}</td>
                      <td className="pl-2 tabular-nums">{formatTempDate(l.createdAt)}</td>
                      <td className="pl-2 tabular-nums">{formatTempDate(l.lastLoginAt)}</td>
                      <td className="pl-2 text-right">
                        <Button size="sm" variant="ghost" onClick={() => setUnlink(l)}>
                          <Link2Off className="mr-1.5 h-4 w-4" aria-hidden />{t('pages.portalSettings.unlink')}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={!!unlink}
        onOpenChange={(o) => { if (!o) setUnlink(null); }}
        title={t('pages.portalSettings.unlinkTitle')}
        description={t('pages.portalSettings.unlinkDescription', { nickname: unlink?.nickname ?? '' })}
        confirmLabel={t('pages.portalSettings.unlink')}
        destructive
        loading={remove.isPending}
        onConfirm={() => unlink && remove.mutate(unlink.id)}
      />
    </div>
  );
}
