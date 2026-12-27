import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { SNAPSHOT_RESET_EXCLUDED_FIELDS } from '@ts6/common';
import type { SnapshotClientRef, SnapshotCompareKind, SnapshotCompareResult, SnapshotMemberChange, SnapshotObjectDiff, SnapshotPermValue } from '@ts6/common';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Pager } from '@/components/connection-journal/table-parts';
import { Search } from 'lucide-react';
import { fieldValue } from './ResetDialog';

const PAGE_SIZE = 25;
const KINDS: SnapshotCompareKind[] = ['server', 'serverGroup', 'channelGroup', 'channel', 'client', 'channelClient'];

/** What of a result is shown; kept by the page, so that it survives a new comparison. */
export interface CompareView { search: string; kind: 'all' | SnapshotCompareKind; page: number }
export const COMPARE_VIEW: CompareView = { search: '', kind: 'all', page: 1 };

type ObjectSelect = { checked: boolean; onChange: () => void };
type ObjectPick = { has: (item: 'perm' | 'field', key: string) => boolean; toggle: (item: 'perm' | 'field', key: string) => void };

/** The differences between two states: counts per kind, a search, and one card per object. */
export function CompareResult({ result, labels, view, onView, note, actions, selectOf, pickOf }: {
  result: SnapshotCompareResult;
  /** The column headings: before and after, or the two servers. */
  labels: [string, string];
  view: CompareView;
  onView: (v: CompareView) => void;
  /** Shown below the counts. */
  note?: ReactNode;
  /** What can be done with the ticked objects, above the list. */
  actions?: ReactNode;
  /** Makes an object tickable. */
  selectOf?: (o: SnapshotObjectDiff) => ObjectSelect | undefined;
  /** Makes the single rows of an object tickable. */
  pickOf?: (o: SnapshotObjectDiff) => ObjectPick | undefined;
}) {
  const { t } = useTranslation();
  const { search, kind, page } = view;
  const byName = result.matchedBy === 'name';
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const isClient = (c: SnapshotClientRef | undefined) => !!c && matchesClient(c, q);
    return result.objects.filter((o) => (kind === 'all' || o.kind === kind) && (!q
      || o.name.toLowerCase().includes(q) || String(o.id) === q || String(o.idBefore) === q
      || o.perms.some((p) => p.perm.includes(q)) || o.fields.some((f) => f.field.includes(q))
      || isClient(o.client) || o.members.some((m) => isClient(m.client))));
  }, [result, search, kind]);

  const countLine = (k: SnapshotCompareKind) => {
    const c = result.counts[k];
    if (k === 'server') return t('pages.snapshotCompare.settingCount', { count: result.objects.find((o) => o.kind === 'server')?.fields.length ?? 0 });
    if (k === 'client' || k === 'channelClient') return t('pages.snapshotCompare.countLineClients', { changed: c.changed, unmatched: c.added + c.removed, unchanged: c.unchanged });
    return t(byName ? 'pages.snapshotCompare.countLineServers' : 'pages.snapshotCompare.countLine', { ...c });
  };
  const shown = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  return (
    <div className="space-y-3" data-testid="snapshot-compare-result">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
        {KINDS.map((k) => (
          <Card key={k}>
            <CardContent className="p-3 text-sm">
              <div className="font-medium">{t(`pages.snapshotCompare.kinds.${k}`)}</div>
              <div className="text-xs text-muted-foreground">
                {countLine(k)}
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      {note}
      {result.channelGroupMembersOnlyIn && (
        <p className="text-xs text-muted-foreground" data-testid="channel-members-note">
          {t('pages.snapshotCompare.channelMembersOnlyIn', { side: labels[result.channelGroupMembersOnlyIn.side === 'before' ? 0 : 1], count: result.channelGroupMembersOnlyIn.count })}
        </p>
      )}
      {result.objects.length === 0 ? (
        <p className="text-sm" data-testid="snapshot-compare-empty">{t(result.channelGroupMembersOnlyIn ? 'pages.snapshotCompare.noOtherDifferences' : 'pages.snapshotCompare.noDifferences')}</p>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            <div className="relative flex-1 min-w-[200px] max-w-md">
              <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" aria-hidden />
              <Input className="pl-8" value={search} onChange={(e) => onView({ ...view, search: e.target.value, page: 1 })}
                placeholder={t('pages.snapshotCompare.searchPlaceholder')} aria-label={t('pages.snapshotCompare.searchPlaceholder')} />
            </div>
            <Select value={kind} onValueChange={(v) => onView({ ...view, kind: v as typeof kind, page: 1 })}>
              <SelectTrigger className="w-[200px]" aria-label={t('pages.snapshotCompare.kindFilter')}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('pages.snapshotCompare.allKinds')}</SelectItem>
                {KINDS.map((k) => <SelectItem key={k} value={k}>{t(`pages.snapshotCompare.kinds.${k}`)}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {actions}
          {shown.map((o) => (
            <ObjectDiff key={`${o.kind}-${o.status}-${o.id}-${o.client?.uid ?? o.client?.cldbid}`} o={o} labels={labels} search={search} byName={byName}
              select={selectOf?.(o)} pick={pickOf?.(o)} />
          ))}
          {filtered.length === 0 && <p className="text-sm text-muted-foreground">{t('pages.snapshotCompare.noMatch')}</p>}
          <Pager page={page} pageSize={PAGE_SIZE} total={filtered.length} onPage={(p) => onView({ ...view, page: p })}
            countText={t('pages.snapshotCompare.objectCount', { count: filtered.length })} />
        </>
      )}
    </div>
  );
}

const STATUS_VARIANT = { added: 'success', removed: 'destructive', changed: 'warning' } as const;

function ObjectDiff({ o, labels, search, byName, select, pick }: {
  o: SnapshotObjectDiff;
  labels: [string, string];
  search: string;
  /** Two servers: nothing was added or removed, it is on one of them only. */
  byName: boolean;
  select?: ObjectSelect;
  /** An object that still exists: its rows can be ticked to set them back to the snapshot. */
  pick?: ObjectPick;
}) {
  const { t } = useTranslation();
  const rowPick = (item: 'perm' | 'field', key: string, label: string): RowPick =>
    pick && !(item === 'field' && SNAPSHOT_RESET_EXCLUDED_FIELDS.includes(key))
      ? { checked: pick.has(item, key), onChange: () => pick.toggle(item, key), label: t('pages.snapshotCompare.reset.select', { name: label }) }
      : null;
  const fieldLabel = (f: string) => t(`pages.snapshotCompare.fields.${f}`, { defaultValue: f });
  const value = (field: string, v: string | null) => (v === null ? '—' : fieldValue(t, field, v));
  const perm = (p: SnapshotPermValue | null) => {
    if (!p) return '—';
    const flags = [p.negated && t('pages.snapshotCompare.negated'), p.skip && t('pages.snapshotCompare.skip')].filter(Boolean);
    return flags.length ? `${p.value} (${flags.join(', ')})` : String(p.value);
  };
  // A new or removed group lists all of its permissions: folded away unless opened.
  const foldPerms = o.status !== 'changed' && o.perms.length > 0;
  const permTable = (
    <DiffTable head={t('pages.snapshotCompare.permission')} labels={labels} rows={o.perms.map((p) => [p.perm, perm(p.before), perm(p.after)])}
      picks={pick ? o.perms.map((p) => rowPick('perm', p.perm, p.perm)) : undefined} mono />
  );
  return (
    <Card data-testid="snapshot-compare-object">
      <CardContent className="p-3 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          {select && (
            <Checkbox checked={select.checked} onCheckedChange={select.onChange} data-testid="restore-select"
              aria-label={t('pages.snapshotCompare.restore.select', { name: o.name })} />
          )}
          <Badge variant={byName ? 'secondary' : STATUS_VARIANT[o.status]} className="max-w-full break-all whitespace-normal">
            {!byName ? t(`pages.snapshotCompare.status.${o.status}`) : o.status === 'changed' ? t('pages.snapshotCompare.differs') : t('pages.snapshotCompare.onlyOn', { side: labels[o.status === 'removed' ? 0 : 1] })}
          </Badge>
          <span className="text-xs text-muted-foreground">{t(`pages.snapshotCompare.kinds.${o.kind}`)}</span>
          <span className="font-medium break-all">{o.name}</span>
          {o.kind !== 'server' && <span className="text-xs text-muted-foreground">{o.idBefore ? `#${o.idBefore} / #${o.id}` : `#${o.id}`}</span>}
          {o.kind === 'channelClient' && <span className="text-sm break-all">{clientLabel(o.client!)}</span>}
          {o.client?.uid && <span className="text-xs text-muted-foreground font-mono break-all">{o.client.uid}</span>}
        </div>
        {o.client && o.status !== 'changed' && <p className="text-xs text-muted-foreground">{t(`pages.snapshotCompare.unmatched.${o.kind}`)}</p>}
        {o.fields.length > 0 && (
          <DiffTable head={t('pages.snapshotCompare.field')} labels={labels} rows={o.fields.map((f) => [fieldLabel(f.field),
            f.hidden ? t('pages.snapshotCompare.notShown') : value(f.field, f.before), f.hidden ? t('pages.snapshotCompare.status.changed') : value(f.field, f.after)])}
            picks={pick ? o.fields.map((f) => rowPick('field', f.field, fieldLabel(f.field))) : undefined} />
        )}
        {foldPerms ? (
          <details>
            <summary className="cursor-pointer text-xs text-muted-foreground">{t('pages.snapshotCompare.permissionCount', { count: o.perms.length })}</summary>
            <div className="mt-2">{permTable}</div>
          </details>
        ) : o.perms.length > 0 && permTable}
        {o.members.length > 0 && <MemberDiff o={o} labels={labels} search={search} byName={byName} />}
      </CardContent>
    </Card>
  );
}

const clientLabel = (c: SnapshotClientRef) => (c.uid ? `${c.name} (#${c.cldbid})` : `#${c.cldbid}`);

const matchesClient = (c: SnapshotClientRef, q: string) => c.name.toLowerCase().includes(q) || c.uid?.toLowerCase() === q || String(c.cldbid) === q;

const MEMBERS_SHOWN = 50;

/** Who joined or left a server group, or whose channel group in a channel is another one. */
function MemberDiff({ o, labels, search, byName }: { o: SnapshotObjectDiff; labels: [string, string]; search: string; byName: boolean }) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
  // In a server group only "member or not" matters; in a channel, which group.
  const held = (v: SnapshotMemberChange['before']) => (v === null ? '—' : o.kind === 'serverGroup' ? t('pages.snapshotCompare.member') : v);
  // The clients the search found come first, so none of them hides behind "show all".
  const q = search.trim().toLowerCase();
  const hits = q ? o.members.filter((m) => matchesClient(m.client, q)) : [];
  const members = hits.length ? [...hits, ...o.members.filter((m) => !hits.includes(m))] : o.members;
  const shown = all ? members : members.slice(0, Math.max(MEMBERS_SHOWN, hits.length));
  const name = (m: SnapshotMemberChange) => `${clientLabel(m.client)}${!m.onlyIn ? '' : ` · ${byName ? t('pages.snapshotCompare.memberOnlyOn', { side: labels[m.onlyIn === 'before' ? 0 : 1] }) : t(`pages.snapshotCompare.memberOnlyIn.${m.onlyIn}`)}`}`;
  const table = (
    <>
      <DiffTable head={t(o.kind === 'serverGroup' ? 'pages.snapshotCompare.memberHead' : 'pages.snapshotCompare.channelMemberHead')} labels={labels}
        rows={shown.map((m) => [name(m), held(m.before), held(m.after)])} />
      {shown.length < o.members.length && (
        <Button variant="link" size="sm" className="px-0" onClick={() => setAll(true)}>{t('pages.snapshotCompare.showAllMembers', { count: o.members.length })}</Button>
      )}
    </>
  );
  return (
    <div data-testid="member-diff">
      {o.status === 'changed' ? table : (
        <details>
          <summary className="cursor-pointer text-xs text-muted-foreground">{t('pages.snapshotCompare.memberCount', { count: o.members.length })}</summary>
          <div className="mt-2">{table}</div>
        </details>
      )}
    </div>
  );
}

type RowPick = { checked: boolean; onChange: () => void; label: string } | null;

function DiffTable({ head, labels, rows, picks, mono }: { head: string; labels: [string, string]; rows: string[][]; picks?: RowPick[]; mono?: boolean }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead>
          <tr className="text-left text-muted-foreground">
            <th className="py-1 pr-3 font-medium w-2/5">{head}</th>
            <th className="py-1 pr-3 font-medium w-3/10">{labels[0]}</th>
            <th className="py-1 font-medium">{labels[1]}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([name, before, after], i) => (
            <tr key={name} className="border-t border-border/50 align-top">
              <td className={`py-1 pr-3 ${mono ? 'font-mono break-all' : 'break-words'}`}>
                {picks?.[i] && (
                  <Checkbox className="mr-2 align-middle" checked={picks[i]!.checked} onCheckedChange={picks[i]!.onChange} aria-label={picks[i]!.label} data-testid="reset-select" />
                )}
                {name}
              </td>
              <td className="py-1 pr-3 whitespace-pre-wrap break-words">{before}</td>
              <td className="py-1 whitespace-pre-wrap break-words">{after}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
