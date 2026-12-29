import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { ModerationNoticeLanguage } from '@ts6/common';
import { toast } from 'sonner';
import i18n from '@/lib/i18n';
import { moderationApi, type CaseQuery } from '@/api/moderation.api';
import { tempGroupErrorMessage } from '@/components/temporary-groups/TemporaryGroups';
import { useAuthStore } from '@/stores/auth.store';
import { useServerStore } from '@/stores/server.store';
import { useServerGroups } from './use-groups';

const REFRESH_MS = 30_000;

/** The moderation's own refusals by code; the rest as for temporary groups. */
export function moderationErrorText(err: any, t: TFunction): string {
  const code = err?.response?.data?.code;
  return typeof code === 'string' && i18n.exists(`pages.moderation.errors.${code}`) ? t(`pages.moderation.errors.${code}`) : tempGroupErrorMessage(err, t);
}

/** The default text a warned client gets is there in these two. */
export const noticeLanguage = (language: string): ModerationNoticeLanguage => (language.startsWith('de') ? 'de' : 'en');

/** Writing takes the right to read as well, as in the backend. */
export const useCanModerate = () => useAuthStore((s) => s.can('moderation.view') && s.can('moderation.manage'));

function useScoped<R>(key: unknown[], run: (c: number, s: number) => Promise<R>, { enabled = true, refetchInterval, notifyOnChangeProps }: { enabled?: boolean; refetchInterval?: number; notifyOnChangeProps?: 'all' } = {}) {
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  return useQuery({ queryKey: ['moderation', c, s, ...key], queryFn: () => run(c!, s!), enabled: enabled && !!c && !!s, refetchInterval, notifyOnChangeProps, staleTime: 0 });
}

/** While a filter changes the list before stays, but never the one of another server. */
export function useModerationCases(q: CaseQuery) {
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  return useQuery({
    queryKey: ['moderation', c, s, 'cases', q],
    queryFn: () => moderationApi.cases(c!, s!, q),
    enabled: !!c && !!s,
    refetchInterval: REFRESH_MS,
    staleTime: 0,
    placeholderData: (before, query) => (query?.queryKey[1] === c && query?.queryKey[2] === s ? before : undefined),
  });
}
// Rendered again with every poll, also when nothing changed: a warning runs out by the clock.
const LIVE = { refetchInterval: REFRESH_MS, notifyOnChangeProps: 'all' } as const;
export const useModerationCase = (id: number) => useScoped(['case', id], (c, s) => moderationApi.case(c, s, id), LIVE);
export const useModerationFile = (uid: string, enabled = true) => useScoped(['file', uid], (c, s) => moderationApi.file(c, s, uid), { ...LIVE, enabled });
export const useKnownClients = (q: string) => useScoped(['known', q], (c, s) => moderationApi.knownClients(c, s, q));
export const useModerationAssignees = () => useScoped(['assignees'], moderationApi.assignees, { enabled: useCanModerate() });
export const usePunishmentGroups = () => useScoped(['punishment-groups'], moderationApi.punishmentGroups, { enabled: useCanModerate(), refetchInterval: REFRESH_MS });
export const useWarningNotice = () => useScoped(['notice'], moderationApi.notice);
export const useModerationSettings = () => useScoped(['settings'], moderationApi.settings);

/** A server group's name for whoever may see it, else its id. */
export function useGroupName(): (sgid: number) => string {
  const { data } = useServerGroups(useAuthStore((s) => s.can('groups.view')));
  const punishments = usePunishmentGroups().data ?? [];
  const names = new Map<number, string>([...(Array.isArray(data) ? data : []), ...punishments].map((g: { sgid: number | string; name: string }) => [Number(g.sgid), g.name]));
  return (sgid) => names.get(sgid) ?? `#${sgid}`;
}

/** One write; `done` names what the toast says. It refreshes everything the pages show about the virtual server. */
export function useModerationAction<A, R>(run: (c: number, s: number, args: A) => Promise<R>, done?: (t: TFunction, result: R) => string | undefined) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  return useMutation({
    mutationFn: (args: A) => run(c!, s!, args),
    onSuccess: (result) => { const text = done?.(t, result); if (text) toast.success(text); },
    onError: (err) => { toast.error(moderationErrorText(err, t)); },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['moderation', c, s] });
      void qc.invalidateQueries({ queryKey: ['temporary-groups', c, s] });
    },
  });
}
