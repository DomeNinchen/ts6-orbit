// What the migration assistant and deploying templates both show: what is created, which rights are missing, channel passwords.
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { SnapshotMigrateCheck, SnapshotObjectKind, SnapshotRestoreOutcome } from '@ts6/common';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { keyOf, pathOf } from '@/lib/transfer-outcomes';

/** What was decided for each channel that had a password, by keyOf(). */
export interface PasswordChoices {
  passwords: Record<string, string>;
  /** Channels that deliberately come over without the password they had. */
  open: Record<string, boolean>;
}

export function Section({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <Card>
      <CardHeader className="pb-2"><CardTitle className="text-sm font-medium break-words">{title}</CardTitle></CardHeader>
      <CardContent className="space-y-3">{children}</CardContent>
    </Card>
  );
}

/** What the connection of the target may not do. `notChecked`: settings change too, whose rights nobody looked up. */
export function RightsView({ check, notChecked = false }: { check: Omit<SnapshotMigrateCheck, 'leftOut'>; notChecked?: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1 text-sm" data-testid="migrate-rights">
      <h3 className="font-medium">{t('pages.serverMigration.rights.title')}</h3>
      {check.missingRights.length > 0 && (
        <>
          <p className="text-amber-800 dark:text-amber-500">{t('pages.serverMigration.rights.missing')}</p>
          <ul className="list-disc pl-5 text-xs">
            {check.missingRights.map((r) => (
              <li key={r.perm}><span className="font-mono break-all">{r.perm}</span>{r.perm.startsWith('i_') && ` (${t('pages.serverMigration.rights.value', { need: r.need, has: r.has })})`}</li>
            ))}
          </ul>
        </>
      )}
      {check.rightsUnknown && <p className="text-amber-800 dark:text-amber-500">{t('pages.serverMigration.rights.unknown')}</p>}
      {check.cannotGive.length > 0 && (
        <details data-testid="migrate-cannot-give">
          <summary className="cursor-pointer text-amber-800 dark:text-amber-500">{t('pages.serverMigration.rights.cannotGive', { count: check.cannotGive.length })}</summary>
          <p className="mt-1 text-xs font-mono break-words text-muted-foreground">{check.cannotGive.join(', ')}</p>
        </details>
      )}
      {notChecked && <p className="text-xs text-muted-foreground">{t('pages.serverMigration.rights.notChecked')}</p>}
      {!notChecked && !check.rightsUnknown && check.missingRights.length + check.cannotGive.length === 0 && <p className="text-xs text-muted-foreground">{t('pages.serverMigration.rights.ok')}</p>}
    </div>
  );
}

export function NameList({ kind, items, all }: { kind: SnapshotObjectKind; items: SnapshotRestoreOutcome[]; all: SnapshotRestoreOutcome[] }) {
  const { t } = useTranslation();
  const title = t(`pages.serverMigration.create.${kind}`, { count: items.length });
  if (items.length === 0) return <p className="text-sm text-muted-foreground">{title}</p>;
  return (
    <details>
      <summary className="cursor-pointer text-sm">{title}</summary>
      <ul className="list-disc pl-5 mt-1 text-xs text-muted-foreground">
        {items.map((o) => <li key={keyOf(o)} className="break-words">{pathOf(all, o)}</li>)}
      </ul>
    </details>
  );
}

/** TeamSpeak keeps only a hash of a channel password: each channel needs a new one, or comes over deliberately without. */
export function Passwords<C extends PasswordChoices>({ items, all, choices, onChange, disabled }: {
  items: SnapshotRestoreOutcome[]; all: SnapshotRestoreOutcome[]; choices: C; onChange: (f: (c: C) => C) => void; disabled: boolean;
}) {
  const { t } = useTranslation();
  const [common, setCommon] = useState('');
  return (
    <Section title={t('pages.serverMigration.passwords.title')}>
      <p className="text-xs text-muted-foreground">{t('pages.serverMigration.passwords.description')}</p>
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1 w-full sm:w-64">
          <Label htmlFor="migrate-pw-all" className="text-xs">{t('pages.serverMigration.passwords.common')}</Label>
          <Input id="migrate-pw-all" type="password" autoComplete="new-password" value={common} disabled={disabled} onChange={(e) => setCommon(e.target.value)} />
        </div>
        <Button variant="outline" disabled={disabled || common === ''} data-testid="migrate-pw-apply"
          onClick={() => onChange((c) => ({ ...c, passwords: { ...c.passwords, ...Object.fromEntries(items.filter((o) => !c.open[keyOf(o)]).map((o) => [keyOf(o), common])) } }))}>
          {t('pages.serverMigration.passwords.apply')}
        </Button>
      </div>
      <ul className="space-y-3">
        {items.map((o) => {
          const key = keyOf(o);
          return (
            <li key={key} className="space-y-1" data-testid="migrate-password">
              <Label htmlFor={`pw-${key}`} className="text-xs break-words">{pathOf(all, o)}</Label>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <Input id={`pw-${key}`} className="w-full sm:w-64" type="password" autoComplete="new-password" disabled={disabled || choices.open[key]} value={choices.open[key] ? '' : choices.passwords[key] ?? ''}
                  onChange={(e) => onChange((c) => ({ ...c, passwords: { ...c.passwords, [key]: e.target.value } }))} />
                <span className="flex items-center gap-2">
                  <Checkbox id={`open-${key}`} aria-label={`${t('pages.serverMigration.passwords.without')}: ${pathOf(all, o)}`} checked={!!choices.open[key]} disabled={disabled} onCheckedChange={(v) => onChange((c) => ({ ...c, open: { ...c.open, [key]: v === true } }))} />
                  <Label htmlFor={`open-${key}`} className="text-xs font-normal">{t('pages.serverMigration.passwords.without')}</Label>
                </span>
              </div>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
