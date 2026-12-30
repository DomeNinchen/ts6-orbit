import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router';
import { Save } from 'lucide-react';
import type { PackageComposition, PackageSource } from '@ts6/common';
import { packagesApi } from '@/api/library.api';
import { PACKAGES, usePackages } from '@/hooks/use-packages';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { Section } from '@/components/snapshot/TransferParts';
import { DeployEntries, type FreeChoice } from '@/components/templates/DeployEntries';
import { COMPOSITION, DeployRun, type DeployPhase } from '@/components/templates/DeployRun';
import { PackageEditor } from '@/components/templates/PackageEditor';
import { SaveAsPackage } from '@/components/templates/SaveAsPackage';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { isPackageChanged } from '@/lib/deploy';
import { hasNameProblem, isEmptyLayout, layoutOf, type FullLayout } from '@/lib/package-layout';

const FREE = 'free';

/** Puts a package, or a free choice of the library, on one or several virtual servers (#714). */
export function DeployTab() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const packageId = params.get('package');
  const { data: packages, error: packagesError } = usePackages();
  const [choice, setChoice] = useState<FreeChoice>({ ticked: new Set(), newMusicBots: [] });
  const [free, setFree] = useState<PackageSource | null>(null);
  const source = packageId ? { packageId: Number(packageId) } : free;
  // Asked for again only on purpose: the changes made to it go with it.
  const composition = useQuery({
    queryKey: [COMPOSITION, source], queryFn: () => packagesApi.compose(source!), enabled: source !== null,
    staleTime: Infinity, gcTime: 0, retry: false, refetchOnReconnect: false,
  });
  const { data, error } = composition;
  const [draft, setDraft] = useState<{ of: PackageComposition; layout: FullLayout } | null>(null);
  const [changed, setChanged] = useState(false);
  const [saving, setSaving] = useState(false);
  const [phase, setPhase] = useState<DeployPhase>(null);

  const layout = data && (draft?.of === data ? draft.layout : layoutOf(data.file));
  const content = source && data && layout && !isEmptyLayout(layout) ? { source, hash: data.hash, layout, nameProblem: hasNameProblem(data.file, layout) } : null;
  const startOver = () => { setChanged(false); setFree(null); };
  const recompose = async () => {
    setChanged(true);
    void qc.invalidateQueries({ queryKey: PACKAGES });
    await composition.refetch();
  };

  return (
    <div className="space-y-5">
      <fieldset disabled={phase !== null} className="min-w-0 space-y-5">
        <div data-testid="deploy-source">
          <Section title={t('pages.templates.deploy.source.title')}>
            {packagesError && !packages && <LoadError error={packagesError} />}
            <div className="space-y-1">
              <Label htmlFor="deploy-package" className="text-xs">{t('pages.templates.deploy.source.label')}</Label>
              <Select value={packageId || FREE} disabled={phase !== null} onValueChange={(v) => { startOver(); setParams({ tab: 'deploy', ...(v === FREE ? {} : { package: v }) }, { replace: true }); }}>
                <SelectTrigger id="deploy-package" className="w-full sm:w-96" data-testid="deploy-package"><SelectValue placeholder={t('pages.templates.deploy.source.pick')} /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={FREE}>{t('pages.templates.deploy.source.free')}</SelectItem>
                  {packages?.map((p) => <SelectItem key={p.id} value={String(p.id)}>{t('pages.templates.packages.one')}: {p.name} v{p.version}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            {!packageId && <DeployEntries choice={choice} onChange={(c) => { startOver(); setChoice(c); }} onShow={(s) => { setFree(s); if (error) void composition.refetch(); }} />}
          </Section>
        </div>

        {source && (
          <div data-testid="deploy-contents">
            <Section title={t('pages.templates.deploy.contents.title')}>
              <p className="text-xs text-muted-foreground">{t('pages.templates.deploy.contents.hint')}</p>
              {changed && <p className="text-sm text-amber-800 dark:text-amber-500" role="alert">{t('pages.templates.deploy.contents.changed')}</p>}
              {error && (
                <>
                  <LoadError error={error} />
                  <Button variant="outline" size="sm" onClick={() => void composition.refetch()}>{t('common.retry')}</Button>
                </>
              )}
              {composition.isLoading && <p className="text-xs text-muted-foreground">{t('common.loading')}</p>}
              {data && layout && (
                <PackageEditor key={data.hash} file={data.file} layout={layout} onChange={(next) => setDraft({ of: data, layout: next })} naming emptyText={t('pages.templates.deploy.contents.empty')} />
              )}
              {!packageId && content && (
                <Button variant="outline" size="sm" onClick={() => setSaving(true)} disabled={content.nameProblem} data-testid="deploy-save-as">
                  <Save className="h-4 w-4 mr-1" /> {t('pages.templates.deploy.saveAs.button')}
                </Button>
              )}
            </Section>
          </div>
        )}
      </fieldset>

      <DeployRun content={content} phase={phase} onPhase={setPhase} onCheck={() => setChanged(false)} onChanged={recompose} />

      {saving && content && (
        <SaveAsPackage content={{ ...free, layout: content.layout, hash: content.hash }} onClose={() => setSaving(false)}
          onFailed={(err) => { if (isPackageChanged(err)) { setSaving(false); void recompose(); } }} />
      )}
    </div>
  );
}
