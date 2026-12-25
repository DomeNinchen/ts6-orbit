import { useTranslation } from 'react-i18next';
import { FLOW_TEST_RESPONSE_BODY_MAX, type FlowTestResponse } from '@ts6/common';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';

const KINDS = ['none', 'success', 'httpError', 'timeout', 'networkError'] as const;

/**
 * The answer an HTTP Request or Webhook node gets in test mode (#51). Saved with the flow but never used by a
 * real run, and left out of a template export. `undefined` = no test response (the answer stays unknown).
 */
export function TestResponseFields({ value, onChange }: { value: FlowTestResponse | undefined; onChange: (v: FlowTestResponse | undefined) => void }) {
  const { t } = useTranslation();
  const kind = value?.kind ?? 'none';
  const setKind = (k: (typeof KINDS)[number]) => {
    if (k === 'none') return onChange(undefined);
    if (k === 'success') return onChange({ kind: k, status: 200, body: value?.body ?? '' });
    if (k === 'httpError') return onChange({ kind: k, status: 500 });
    onChange({ kind: k });
  };
  return (
    <div className="space-y-2 rounded-md border border-dashed border-border p-2">
      <div>
        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.testResponse.label')}</Label>
        <Select value={kind} onValueChange={(v) => setKind(v as (typeof KINDS)[number])}>
          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
          <SelectContent>
            {KINDS.map((k) => <SelectItem key={k} value={k}>{t(`pages.botEditor.config.testResponse.kind.${k}`)}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      {(kind === 'success' || kind === 'httpError') && (
        <div>
          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.testResponse.status')}</Label>
          <Input
            type="number"
            className="h-7 text-xs mt-1 font-mono-data"
            min={kind === 'success' ? 200 : 400}
            max={kind === 'success' ? 299 : 599}
            value={value?.status ?? ''}
            onChange={(e) => onChange({ ...value!, status: Number(e.target.value) })}
          />
        </div>
      )}
      {kind === 'success' && (
        <div>
          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.testResponse.body')}</Label>
          <Textarea
            className="text-xs mt-1 font-mono-data min-h-16"
            placeholder='{"allowed":true}'
            maxLength={FLOW_TEST_RESPONSE_BODY_MAX}
            value={value?.body ?? ''}
            onChange={(e) => onChange({ ...value!, body: e.target.value })}
          />
        </div>
      )}
      <p className="text-[9px] text-muted-foreground">{t('pages.botEditor.config.testResponse.hint')}</p>
    </div>
  );
}
