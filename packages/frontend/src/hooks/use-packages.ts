import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import type { ServerTemplateFile } from '@ts6/common';
import type { LibraryTemplate } from '@/api/bots.api';
import { packagesApi } from '@/api/library.api';
import { errorReason } from '@/lib/ts-errors';

/** The packages of the template library (#714); what is in one is cached below it. */
export const PACKAGES = ['template-packages'] as const;

export const usePackages = () => useQuery({ queryKey: PACKAGES, queryFn: packagesApi.list });

/** A package with its file; its version changes with what is in it. */
export const usePackage = (entry: LibraryTemplate | undefined) => useQuery({
  queryKey: [...PACKAGES, entry?.id, entry?.version],
  enabled: entry !== undefined,
  queryFn: async () => {
    const { file, ...rest } = await packagesApi.get(entry!.id);
    return { ...rest, template: JSON.parse(file) as ServerTemplateFile };
  },
});

/** Stores a new package and says how it went. */
export function useCreatePackage(onSaved: () => void, onFailed?: (error: unknown) => void) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: packagesApi.create,
    onSuccess: ({ name, version }) => {
      toast.success(t('pages.templates.packages.saved', { name, version }));
      void qc.invalidateQueries({ queryKey: PACKAGES });
      onSaved();
    },
    onError: (err) => {
      toast.error(t('pages.templates.packages.saveFailed'), { description: errorReason(err, t) });
      onFailed?.(err);
    },
  });
}
