import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useServerStore } from '@/stores/server.store';
import { useServers, useVirtualServers } from '@/hooks/use-servers';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { Upload } from 'lucide-react';

/** Another virtual server, with the name its column gets. */
export interface OtherServer { configId: number; sid: number; label: string }
export interface SnapshotFile { name: string; snapshot: { version: string | number; data: string } }

/** "Connection / virtual server", as the header names it; the numbers where a list is not there. */
export function serverLabel(servers: any, virtualServers: any, configId: number, sid: number): string {
  const connection = Array.isArray(servers) && servers.find((s: any) => s.id === configId)?.name;
  const vs = Array.isArray(virtualServers) && virtualServers.find((v: any) => Number(v.virtualserver_id) === Number(sid))?.virtualserver_name;
  return `${connection || `#${configId}`} / ${vs || `#${sid}`}`;
}

/** Any other virtual server, also of another connection. */
export function OtherServerPicker({ id, value, onChange }: { id: string; value: OtherServer | undefined; onChange: (o: OtherServer | undefined) => void }) {
  const { t } = useTranslation();
  const { selectedConfigId, selectedSid } = useServerStore();
  const { data: servers } = useServers();
  const [configId, setConfigId] = useState(value?.configId ?? selectedConfigId!);
  const { data: virtualServers, error } = useVirtualServers({ configId });
  const choices = (Array.isArray(virtualServers) ? virtualServers : []).filter((v: any) => configId !== selectedConfigId || Number(v.virtualserver_id) !== Number(selectedSid));
  return (
    <>
      <div className="space-y-1 w-full sm:w-auto">
        <Label htmlFor={`${id}-connection`}>{t('pages.snapshotCompare.connection')}</Label>
        <Select value={String(configId)} onValueChange={(v) => { setConfigId(Number(v)); onChange(undefined); }}>
          <SelectTrigger id={`${id}-connection`} className="w-full sm:w-[200px]"><SelectValue /></SelectTrigger>
          <SelectContent>
            {(Array.isArray(servers) ? servers : []).filter((s: any) => s.hasWebQuery !== false).map((s: any) => <SelectItem key={s.id} value={String(s.id)}>{s.name}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1 w-full sm:w-auto">
        <Label htmlFor={`${id}-virtual`}>{t('pages.snapshotCompare.virtualServer')}</Label>
        <Select value={value ? String(value.sid) : ''} disabled={choices.length === 0}
          onValueChange={(v) => onChange({ configId, sid: Number(v), label: serverLabel(servers, virtualServers, configId, Number(v)) })}>
          <SelectTrigger id={`${id}-virtual`} className="w-full sm:w-[240px]"><SelectValue placeholder={t(virtualServers && choices.length === 0 ? 'pages.snapshotCompare.noOtherServer' : 'pages.snapshotCompare.pickServer')} /></SelectTrigger>
          <SelectContent>
            {choices.map((v: any) => <SelectItem key={v.virtualserver_id} value={String(v.virtualserver_id)}>{v.virtualserver_name}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      {error && !virtualServers && <div className="w-full"><LoadError error={error} /></div>}
    </>
  );
}


/** Chooses a snapshot file and reads it in the browser; `onFile` gets it, or null and what is wrong with it. */
export function SnapshotFileButton({ id, file, onFile }: { id: string; file: SnapshotFile | null; onFile: (file: SnapshotFile | null, error: string | null) => void }) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const pick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    try {
      const json = JSON.parse(await f.text());
      if (typeof json?.data !== 'string' || json.version === undefined) throw new Error();
      onFile({ name: f.name, snapshot: { version: json.version, data: json.data } }, null);
    } catch {
      onFile(null, t('pages.misc.notValidSnapshot'));
    }
  };
  return (
    <div className="space-y-1">
      <Button variant="outline" onClick={() => input.current?.click()} data-testid={`${id}-file`}>
        <Upload className="h-4 w-4 mr-1" /> {file ? file.name : t('pages.snapshotCompare.pickFile')}
      </Button>
      <input ref={input} type="file" accept="application/json,.json" hidden onChange={pick} />
    </div>
  );
}
