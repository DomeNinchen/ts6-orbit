import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { cn } from '@/lib/utils';

export interface TickItem {
  key: string;
  name: string;
  hint?: string | null;
  /** Why it cannot be ticked. */
  off?: string;
}

export function withTicks(ticked: ReadonlySet<string>, keys: string[], on: boolean): Set<string> {
  const next = new Set(ticked);
  for (const key of keys) {
    if (on) next.add(key);
    else next.delete(key);
  }
  return next;
}

/** A heading that ticks everything below it, and its entries. */
export function TickGroup({ name, allLabel, items, ticked, onTick, disabled, error }: {
  name: string; allLabel: string; items: TickItem[]; ticked: ReadonlySet<string>; onTick: (keys: string[], on: boolean) => void; disabled?: boolean; error?: unknown;
}) {
  const able = items.filter((i) => !i.off).map((i) => i.key);
  const on = able.filter((key) => ticked.has(key)).length;
  const some = on > 0 && on < able.length;
  return (
    <fieldset className="min-w-0 space-y-1.5" disabled={disabled} aria-label={name}>
      <div className="flex items-center gap-2 text-xs font-medium">
        <Checkbox aria-label={allLabel} checked={some ? 'indeterminate' : on > 0} disabled={able.length === 0} onCheckedChange={(v) => onTick(able, v === true)} />
        <span className="min-w-0 break-words">{name}</span>
      </div>
      {!!error && <LoadError error={error} />}
      {items.map((i) => (
        <label key={i.key} className="ml-6 flex items-center gap-2 text-sm">
          <Checkbox checked={!i.off && ticked.has(i.key)} disabled={!!i.off} onCheckedChange={(v) => onTick([i.key], v === true)} />
          <span className={cn('min-w-0 break-words', i.off && 'text-muted-foreground')}>{i.name}{i.hint && <span className="block text-xs text-muted-foreground line-clamp-2">{i.hint}</span>}</span>
          {i.off && <Badge variant="secondary">{i.off}</Badge>}
        </label>
      ))}
    </fieldset>
  );
}
