import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { permissionsApi } from '@/api/permissions.api';
import { readGroupExport } from '@/lib/group-import';
import { toastError } from '@/lib/toast-error';
import { errorReason } from '@/lib/ts-errors';
import { useServerStore } from '@/stores/server.store';

/** The import of an export file on the pages Server Groups and Channel Groups: creates each group with its permissions and says how it went. */
export function useGroupImport(type: 'server' | 'channel', createGroup: (name: string) => Promise<any>) {
  const { t } = useTranslation();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const [importing, setImporting] = useState(false);
  const P = `pages.${type}Groups`;
  const idField = type === 'server' ? 'sgid' : 'cgid';
  const addPerm = type === 'server' ? permissionsApi.addServerGroupPerm : permissionsApi.addChannelGroupPerm;

  const importFile = async (file: File) => {
    if (!c || !s) return;
    setImporting(true);
    try {
      const groups = readGroupExport(await file.text(), t, type);
      let imported = 0;
      let permCount = 0;
      let permFailed = 0;
      const skipped: string[] = [];
      for (const g of groups) {
        let id: number;
        try {
          const created = await createGroup(g.name);
          id = Number(created?.[0]?.[idField] ?? created?.[idField]);
        } catch (err) {
          skipped.push(`"${g.name}" (${errorReason(err, t)})`);
          continue;
        }
        imported++;
        for (const p of g.permissions || []) {
          try {
            await addPerm(c, s, id, p);
            permCount++;
          } catch {
            permFailed++;
          }
        }
      }

      if (imported === 0) {
        toast.error(t(`${P}.importFailed`, { reason: skipped[0] || t(`${P}.importFailedNoGroups`) }));
        return;
      }
      let msg = t(`${P}.importSummary`, { imported, total: groups.length, permCount });
      if (permFailed > 0) msg += t(`${P}.importPermSkipped`, { count: permFailed });
      if (skipped.length > 0) msg += t(`${P}.importSkippedList`, { list: skipped.join(', ') });
      if (skipped.length > 0 || permFailed > 0) toast.warning(msg);
      else toast.success(msg);
    } catch (err) {
      toastError(err);
    } finally {
      setImporting(false);
    }
  };

  return { importing, importFile };
}
