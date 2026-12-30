// What a new package and applying a template both show.
import { useTranslation } from 'react-i18next';
import { SERVER_TEMPLATE_FORMAT } from '@ts6/common';
import type { ServerTemplateFile } from '@ts6/common';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { JsonFileButton } from '@/components/snapshot/SnapshotSource';

/** A chosen file; `template` is null when it is none. */
export interface TemplateFile { name: string; template: ServerTemplateFile | null }

export function TemplateFileButton({ id, file, disabled, onFile }: { id: string; file: TemplateFile | null; disabled: boolean; onFile: (file: TemplateFile) => void }) {
  const { t } = useTranslation();
  return (
    <div className="min-w-0 space-y-1">
      <JsonFileButton id={id} label={file?.name ?? t('pages.serverTemplates.apply.pickFile')} disabled={disabled}
        onFile={(name, json) => onFile({ name, template: json?.format === SERVER_TEMPLATE_FORMAT ? json as ServerTemplateFile : null })} />
      {file && !file.template && <p className="text-xs text-destructive" role="alert">{t('pages.serverTemplates.apply.notTemplate')}</p>}
    </div>
  );
}

export function Option({ id, label, checked, onChange, disabled }: { id: string; label: string; checked: boolean; onChange: (v: boolean) => void; disabled: boolean }) {
  return (
    <span className="flex items-center gap-2">
      <Checkbox id={id} checked={checked} disabled={disabled} onCheckedChange={(v) => onChange(v === true)} />
      <Label htmlFor={id} className="font-normal">{label}</Label>
    </span>
  );
}
