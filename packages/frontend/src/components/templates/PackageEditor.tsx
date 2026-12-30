import type { MouseEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, IndentDecrease, IndentIncrease, Trash2 } from 'lucide-react';
import type { ServerTemplateFile } from '@ts6/common';
import { Button } from '@/components/ui/button';
import { Channel, Details, indent, Permissions } from '@/components/templates/ObjectView';
import { changeChannel, changeList, channelRows, sameNames, type FullLayout, type LayoutChange } from '@/lib/package-layout';

const ICONS = { up: ArrowUp, down: ArrowDown, out: IndentDecrease, in: IndentIncrease, remove: Trash2 };
type Lists = 'serverGroups' | 'channelGroups' | 'flows' | 'musicBots';

/** What is in `file` as `layout` arranges it, to move and take out. It asks no API and stores nothing. */
export function PackageEditor({ file, layout, onChange }: { file: ServerTemplateFile; layout: FullLayout; onChange: (layout: FullLayout) => void }) {
  const { t } = useTranslation();
  const channels = new Map(file.channels.map((c) => [c.ref, c]));
  const change = (key: Lists, item: number) => (what: LayoutChange) => onChange({ ...layout, [key]: changeList(layout[key], item, what) });
  const groups = (key: 'serverGroups' | 'channelGroups') => {
    const byRef = new Map(file[key].map((g) => [g.ref, g]));
    return (
      <Part title={t(`nav.items.${key}`)} count={layout[key].length} hint={layout[key].length > 1 && t('pages.templates.packages.editor.sort')}>
        {layout[key].map((ref, i) => {
          const { name, perms } = byRef.get(ref)!;
          return (
            <Item key={ref} name={name} can={{ up: i > 0, down: i < layout[key].length - 1, remove: true }} onChange={change(key, ref)}>
              <Details name={name}><Permissions perms={perms} open /></Details>
            </Item>
          );
        })}
      </Part>
    );
  };
  /** Their order means nothing. */
  const named = (key: 'musicBots' | 'flows', title: string) => (
    <Part title={title} count={layout[key].length}>
      {layout[key].map((i) => <Item key={i} name={file[key]![i].name} can={{ remove: true }} onChange={change(key, i)} />)}
    </Part>
  );
  const rows = channelRows(layout.channels);
  const clash = sameNames(layout.channels, (ref) => channels.get(ref)!.fields.channel_name);
  const empty = !layout.server && [layout.serverGroups, layout.channelGroups, layout.channels, layout.musicBots, layout.flows].every((l) => l.length === 0);

  return (
    <div className="space-y-5">
      {empty && <p className="text-sm text-muted-foreground">{t('pages.templates.packages.editor.empty')}</p>}
      {groups('serverGroups')}
      {groups('channelGroups')}
      <Part title={t('nav.items.channels')} count={rows.length} hint={t('pages.templates.packages.editor.channels')}>
        {rows.map((r) => {
          const c = channels.get(r.ref)!;
          return (
            <Item key={r.ref} name={c.fields.channel_name} depth={r.depth} can={{ up: r.above !== undefined, down: r.below !== undefined, out: r.parent !== 0, in: r.above !== undefined, remove: true }}
              onChange={(what) => onChange({ ...layout, channels: changeChannel(layout.channels, r.ref, what) })}>
              <Channel channel={c} />
              {clash.has(r.ref) && <p className="mt-1 text-xs text-destructive" role="alert">{t('pages.templates.packages.editor.sameName', { name: c.fields.channel_name })}</p>}
            </Item>
          );
        })}
      </Part>
      {named('musicBots', t('nav.items.musicBots'))}
      {named('flows', t('nav.items.botFlows'))}
      {layout.server && (
        <ul><Item name={t('pages.serverTemplates.changes.server')} can={{ remove: true }} onChange={() => onChange({ ...layout, server: false })} /></ul>
      )}
    </div>
  );
}

function Part({ title, count, hint, children }: { title: string; count: number; hint?: ReactNode; children: ReactNode }) {
  if (count === 0) return null;
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium">{title} <span className="font-normal text-muted-foreground">({count})</span></h3>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      <ul className="space-y-2">{children}</ul>
    </section>
  );
}

/** The button goes with its row: the keyboard goes on at the row that takes its place, not at the top of the dialog. */
function focusNext({ currentTarget }: MouseEvent) {
  const row = currentTarget.closest('li')!;
  const list = row.parentElement!;
  const at = [...list.children].indexOf(row);
  setTimeout(() => list.children[Math.min(at, list.children.length - 1)]?.querySelector<HTMLElement>(':scope > div:last-child > button:last-child')?.focus());
}

/** An object with the buttons it can have at all in `can`; false: not where it stands now. */
function Item({ name, depth = 0, can, onChange, children }: {
  name: string; depth?: number; can: Partial<Record<LayoutChange, boolean>>; onChange: (what: LayoutChange) => void; children?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <li className="flex flex-wrap items-start justify-end gap-1" style={indent(depth)} data-testid="package-object">
      <div className="min-w-0 flex-1 basis-40">{children ?? <p className="rounded-md border border-border px-3 py-2 text-sm font-medium break-words">{name}</p>}</div>
      <div className="flex shrink-0 items-center py-1">
        {(Object.keys(ICONS) as LayoutChange[]).filter((what) => what in can).map((what) => {
          const Icon = ICONS[what];
          const label = t(`pages.templates.packages.editor.${what}`, { name });
          return (
            <Button key={what} variant="ghost" size="icon" className={what === 'remove' ? 'h-7 w-7 text-destructive hover:text-destructive' : 'h-7 w-7'} disabled={!can[what]}
              title={label} aria-label={label} onClick={(e) => { if (what === 'remove') focusNext(e); onChange(what); }}>
              <Icon className="h-3.5 w-3.5" />
            </Button>
          );
        })}
      </div>
    </li>
  );
}
