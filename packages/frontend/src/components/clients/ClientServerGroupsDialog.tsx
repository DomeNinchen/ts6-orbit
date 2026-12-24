import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { isBuiltinIconId, normalizeIconId } from '@ts6/common';
import { Search } from 'lucide-react';
import { groupsApi } from '@/api/groups.api';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { useServerGroups } from '@/hooks/use-groups';
import { useServerStore } from '@/stores/server.store';
import { memberErrorReason } from '@/lib/ts-errors';
import { reportBulk, settledOutcomes } from '@/components/shared/BulkResultDialog';
import { IconImage } from '@/components/icons/IconImage';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

export interface GroupsTarget { cldbid: number; name: string; servergroups: number[] }

/** Ticks a client into or out of regular server groups; each change runs on its own and is reported per group. */
export function ClientServerGroupsDialog({ target, onClose }: { target: GroupsTarget | null; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const { data, error } = useServerGroups(!!target);
  const [query, setQuery] = useState('');
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);

  // Start over only when the dialog opens for a (different) client. The caller builds `target` anew on
  // every render, and the channel tree re-renders whenever its client list refreshes: resetting on that
  // threw the user's ticks away after a few seconds.
  const openFor = target?.cldbid ?? null;
  const [startedFor, setStartedFor] = useState<number | null>(null);
  if (openFor !== startedFor) {
    setStartedFor(openFor);
    if (target) { setChecked(new Set(target.servergroups)); setQuery(''); }
  }

  // Regular groups only: templates and query groups cannot hold a voice client.
  const groups = useMemo(() => (Array.isArray(data) ? data : [])
    .filter((g: any) => Number(g.type) === 1)
    .map((g: any) => ({ sgid: Number(g.sgid), name: String(g.name), iconId: normalizeIconId(g.iconid), sortid: Number(g.sortid) || 0 }))
    .sort((a, b) => a.sortid - b.sortid || a.sgid - b.sgid), [data]);
  const shown = groups.filter((g) => g.name.toLowerCase().includes(query.trim().toLowerCase()));

  if (!target) return null;
  const before = new Set(target.servergroups);
  const add = groups.filter((g) => checked.has(g.sgid) && !before.has(g.sgid));
  const remove = groups.filter((g) => !checked.has(g.sgid) && before.has(g.sgid));

  const toggle = (sgid: number) => setChecked((prev) => {
    const next = new Set(prev);
    next.has(sgid) ? next.delete(sgid) : next.add(sgid);
    return next;
  });

  const save = async () => {
    setBusy(true);
    const jobs = [
      ...add.map((g) => ({ id: g.sgid, name: `+ ${g.name}`, run: () => groupsApi.addServerGroupMember(c!, s!, g.sgid, target.cldbid) })),
      ...remove.map((g) => ({ id: g.sgid, name: `- ${g.name}`, run: () => groupsApi.removeServerGroupMember(c!, s!, g.sgid, target.cldbid) })),
    ];
    const results = await Promise.allSettled(jobs.map((j) => j.run()));
    setBusy(false);
    reportBulk(t('components.clientGroups.title', { name: target.name }), t('components.clientGroups.saved', { count: jobs.length }),
      settledOutcomes(jobs, results, (err) => memberErrorReason(err, t)));
    // The tree, the group pages and the client database all show memberships.
    for (const key of ['clients', 'server-group-members', 'client-database-details', 'client-database-groups']) {
      qc.invalidateQueries({ queryKey: [key] });
    }
    onClose();
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('components.clientGroups.title', { name: target.name })}</DialogTitle>
          <DialogDescription>{t('components.clientGroups.hint')}</DialogDescription>
        </DialogHeader>
        <div className="relative">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('components.clientGroups.search')} className="pl-8" aria-label={t('components.clientGroups.search')} autoFocus />
        </div>
        <ul className="max-h-72 overflow-y-auto space-y-0.5">
          {shown.map((g) => (
            <li key={g.sgid}>
              <label className="flex items-center gap-2 rounded-xs px-2 py-1.5 text-sm hover:bg-muted/40 cursor-pointer">
                <Checkbox checked={checked.has(g.sgid)} onCheckedChange={() => toggle(g.sgid)} />
                {g.iconId > 0 && !isBuiltinIconId(g.iconId) ? <IconImage iconId={g.iconId} size={14} alt={g.name} /> : <span className="w-3.5" />}
                <span className="truncate flex-1">{g.name}</span>
                <span className="text-[10px] font-mono-data text-muted-foreground">#{g.sgid}</span>
              </label>
            </li>
          ))}
          {error && !data ? <li className="px-2 py-3"><LoadError error={error} /></li> : shown.length === 0 && <li className="px-2 py-3 text-sm text-muted-foreground">{t('common.noResults')}</li>}
        </ul>
        <DialogFooter className="items-center">
          <span className="mr-auto text-xs text-muted-foreground">{t('components.clientGroups.pending', { add: add.length, remove: remove.length })}</span>
          <Button variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
          <Button disabled={busy || add.length + remove.length === 0} onClick={save}>{t('common.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
