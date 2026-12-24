import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { QueryClient } from '@tanstack/react-query';
import { permissionsApi } from '@/api/permissions.api';
import { errorReason } from '@/lib/ts-errors';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ChevronDown, ChevronRight } from 'lucide-react';

/** The channel permissions the create and edit dialogs offer (issue #526), in this order. */
export const CHANNEL_EXTRA_PERMS = [
  'i_channel_needed_join_power',
  'i_channel_needed_subscribe_power',
  'i_channel_description_view_power',
  'i_channel_needed_modify_power',
  'i_channel_needed_delete_power',
  'i_ft_needed_file_browse_power',
  'i_ft_needed_file_download_power',
  'i_ft_needed_file_upload_power',
  'i_ft_needed_file_rename_power',
  'i_ft_needed_directory_create_power',
] as const;

/** permsid -> the field's text; '' = not set on the channel. */
export type ChannelPermValues = Record<string, string>;

// TeamSpeak stores permission values as 32-bit integers; a larger one answers 1540 "convert error"
const isInt = (v: string) => /^-?\d+$/.test(v.trim()) && Math.abs(Number(v)) <= 2147483647;

/** True when every filled-in field holds a whole number. */
export const channelPermsValid = (values: ChannelPermValues) =>
  CHANNEL_EXTRA_PERMS.every((p) => !values[p]?.trim() || isInt(values[p]));

/** The current values of the ten permissions, from a channelpermlist answer. */
export function channelPermsFromList(list: unknown): ChannelPermValues {
  const values: ChannelPermValues = {};
  for (const row of Array.isArray(list) ? list : []) {
    if ((CHANNEL_EXTRA_PERMS as readonly string[]).includes(row?.permsid)) values[row.permsid] = String(row.permvalue);
  }
  return values;
}

/**
 * Writes what differs from `original` (`{}` for a new channel): a filled field with
 * channeladdperm, a field emptied since with channeldelperm, everything else is left alone.
 * Returns each permission TeamSpeak refused, with its reason.
 */
export async function writeChannelPerms(
  configId: number, sid: number, cid: number,
  values: ChannelPermValues, original: ChannelPermValues, t: TFunction,
): Promise<Array<{ permsid: string; reason: string }>> {
  const changes = CHANNEL_EXTRA_PERMS.filter((p) => (values[p] ?? '').trim() !== (original[p] ?? ''));
  const results = await Promise.allSettled(changes.map((permsid) => {
    const value = (values[permsid] ?? '').trim();
    return value
      ? permissionsApi.addChannelPerm(configId, sid, cid, { permsid, permvalue: Number(value) })
      : permissionsApi.delChannelPerm(configId, sid, cid, { permsid });
  }));
  return changes.flatMap((permsid, i) => {
    const r = results[i];
    return r.status === 'rejected' ? [{ permsid, reason: permErrorText(r.reason, t) }] : [];
  });
}

// 2568 alone says too little; the backend passes on the permission TeamSpeak names. Measured on
// beta15: a key with power 75 on a channel a query admin made (needed_permission_modify_power 100).
function permErrorText(err: any, t: TFunction): string {
  const data = err?.response?.data;
  if (data?.code === 2568 && data.failedPermission === 'i_channel_needed_permission_modify_power') return t('errors.ts.channelIconChannelPower');
  return errorReason(err, t);
}

/** "permission: reason; ..." for a toast or the bulk result dialog. */
export const channelPermFailureText = (failed: Array<{ permsid: string; reason: string }>) =>
  failed.map((f) => `${f.permsid}: ${f.reason}`).join('; ');

/** Everything that shows a channel's permissions - the same keys the icon change refreshes. */
export function invalidateChannelPermQueries(qc: QueryClient, configId: number, sid: number) {
  for (const key of ['entity-perms', 'perm-find', 'perm-overview']) {
    qc.invalidateQueries({ queryKey: [key, configId, sid] });
  }
}

interface ChannelPermsSectionProps {
  values: ChannelPermValues;
  onChange: (values: ChannelPermValues) => void;
  disabled?: boolean;
  /** Shown instead of the fields, e.g. when the current values could not be read. */
  error?: string | null;
  /** Replaces the default hint, e.g. for several channels at once where a field cannot be removed. */
  hint?: string;
}

/** The collapsible "Additional parameters" block; closed and empty it changes nothing. */
export function ChannelPermsSection({ values, onChange, disabled, error, hint }: ChannelPermsSectionProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const filled = CHANNEL_EXTRA_PERMS.filter((p) => values[p]?.trim()).length;

  return (
    <div className="rounded-md border border-border/60">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-xs font-medium hover:bg-muted/30"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
        <span className="flex-1">{t('components.channelPerms.title')}</span>
        {filled > 0 && <span className="text-[11px] text-muted-foreground">{t('components.channelPerms.filledCount', { count: filled })}</span>}
      </button>
      {open && (
        <div className="space-y-2.5 border-t border-border/60 px-3 py-2.5">
          <p className="text-[11px] text-muted-foreground">{hint ?? t('components.channelPerms.hint')}</p>
          {error ? <p className="text-xs text-destructive">{error}</p> : CHANNEL_EXTRA_PERMS.map((permsid) => {
            const value = values[permsid] ?? '';
            const invalid = !!value.trim() && !isInt(value);
            return (
              <div key={permsid} className="grid grid-cols-[minmax(0,1fr)_7.5rem] items-center gap-2">
                <Label htmlFor={`cp-${permsid}`} className="min-w-0 text-xs">
                  <span className="block">{t(`components.channelPerms.perms.${permsid}`)}</span>
                  <span className="block break-all font-mono-data text-[10px] font-normal text-muted-foreground">{permsid}</span>
                </Label>
                <Input
                  id={`cp-${permsid}`}
                  type="number"
                  step={1}
                  inputMode="numeric"
                  className="h-8 text-xs"
                  value={value}
                  disabled={disabled}
                  aria-invalid={invalid}
                  placeholder={t('components.channelPerms.notSet')}
                  onChange={(e) => onChange({ ...values, [permsid]: e.target.value })}
                />
              </div>
            );
          })}
          {!channelPermsValid(values) && <p className="text-[11px] text-destructive">{t('components.channelPerms.wholeNumbers')}</p>}
        </div>
      )}
    </div>
  );
}
