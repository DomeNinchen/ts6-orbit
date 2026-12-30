import { useQuery } from '@tanstack/react-query';
import type { ServerTemplateFile } from '@ts6/common';
import type { LibraryTemplate } from '@/api/bots.api';
import { packagesApi } from '@/api/library.api';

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
