import { useTranslation } from 'react-i18next';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

/** Name and description of a package. */
export function NameFields({ value: { name, description }, onChange }: { value: { name: string; description: string }; onChange: (v: { name: string; description: string }) => void }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-3">
      <div>
        <Label htmlFor="package-name" className="text-xs">{t('common.name')}</Label>
        <Input id="package-name" value={name} maxLength={100} onChange={(e) => onChange({ name: e.target.value, description })} />
      </div>
      <div>
        <Label htmlFor="package-description" className="text-xs">{t('common.description')}</Label>
        <Textarea id="package-description" rows={2} maxLength={2000} value={description} onChange={(e) => onChange({ name, description: e.target.value })} />
      </div>
    </div>
  );
}
