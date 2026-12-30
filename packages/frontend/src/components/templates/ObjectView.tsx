import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import type { ServerTemplateChannel, ServerTemplateFile, ServerTemplatePerms, SnapshotObjectKind } from '@ts6/common';
import { objectLibraryApi } from '@/api/library.api';
import type { LibraryTemplate } from '@/api/bots.api';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { changeValue, fieldValue } from '@/components/snapshot/ResetDialog';

/** Deeper than six levels stands no further to the right, so that a phone still has room for it. */
export const indent = (depth: number) => ({ marginLeft: `${Math.min(depth, 6) * 0.75}rem` });

/** What a library entry holds: the permissions of a group, or the channel tree with settings and permissions. */
export function ObjectView({ kind, entry, onClose }: { kind: SnapshotObjectKind; entry: LibraryTemplate; onClose: () => void }) {
  const { t } = useTranslation();
  // An entry's version changes with what is in it.
  const { data: file, error } = useQuery({
    queryKey: ['object-library', kind, entry.id, entry.version],
    queryFn: async (): Promise<ServerTemplateFile> => JSON.parse((await objectLibraryApi.get(kind, entry.id)).file),
  });
  const depth = new Map<number, number>();
  for (const c of file?.channels ?? []) depth.set(c.ref, c.parent ? (depth.get(c.parent) ?? 0) + 1 : 0);
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto" data-testid="object-view">
        <DialogHeader>
          <DialogTitle className="break-words">{entry.name} <span className="font-normal text-muted-foreground">v{entry.version}</span></DialogTitle>
          <DialogDescription className="break-words">{entry.description ?? t(`pages.snapshotCompare.kinds.${kind}`)}</DialogDescription>
        </DialogHeader>
        {error && !file && <LoadError error={error} />}
        {!file && !error && <p className="text-xs text-muted-foreground">{t('common.loading')}</p>}
        {[...file?.serverGroups ?? [], ...file?.channelGroups ?? []].map((g) => <Permissions key={g.ref} perms={g.perms} open />)}
        {file && file.channels.length > 0 && (
          <ul className="space-y-2">
            {file.channels.map((c) => <li key={c.ref} style={indent(depth.get(c.ref) ?? 0)}><Channel channel={c} /></li>)}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** One object to unfold. What is in it is only built then: a package can hold a whole server. */
export function Details({ name, children }: { name: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="rounded-md border border-border px-3 py-2" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer text-sm font-medium break-words">{name}</summary>
      {open && <div className="mt-2 space-y-2">{children}</div>}
    </details>
  );
}

export function Channel({ channel: c }: { channel: ServerTemplateChannel }) {
  const { t } = useTranslation();
  const { channel_name: name, ...fields } = c.fields;
  return (
    <Details name={<>{name} {c.password && <Badge variant="outline" className="ml-1 text-[10px]">{t('components.objectLibrary.hadPassword')}</Badge>}</>}>
      <Rows rows={Object.entries(fields).map(([f, v]) => [t(`pages.snapshotCompare.fields.${f}`, { defaultValue: f }), fieldValue(t, f, v)])} />
      <Permissions perms={c.perms} />
    </Details>
  );
}

export function Permissions({ perms, open }: { perms: ServerTemplatePerms; open?: boolean }) {
  const { t } = useTranslation();
  const rows = Object.entries(perms).map(([perm, v]) => [perm, changeValue(t, { key: perm, to: typeof v === 'number' ? { value: v, negated: false, skip: false } : { value: v.value, negated: !!v.negated, skip: !!v.skip } })]);
  return (
    <details open={open}>
      <summary className="cursor-pointer text-xs text-muted-foreground">{t('pages.snapshotCompare.permissionCount', { count: rows.length })}</summary>
      <Rows rows={rows} mono />
    </details>
  );
}

function Rows({ rows, mono }: { rows: string[][]; mono?: boolean }) {
  return (
    <dl className="mt-1 text-xs">
      {rows.map(([name, value]) => (
        <div key={name} className="grid grid-cols-[3fr_2fr] gap-3 border-t border-border/50 py-1">
          <dt className={mono ? 'font-mono break-all' : 'break-words'}>{name}</dt>
          <dd className="whitespace-pre-wrap break-words min-w-0">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
