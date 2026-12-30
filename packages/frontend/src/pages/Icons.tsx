import { useCallback, useMemo, useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle, Image as ImageIcon, Search, Trash2, Upload, X, CheckSquare,
} from 'lucide-react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { BulkResult, IconUsageRef, ServerIcon } from '@ts6/common';
import { BulkPreview, reportBulk, useBulkPreview } from '@/components/shared/BulkResultDialog';
import { iconsApi } from '@/api/icons.api';
import { useServerStore } from '@/stores/server.store';
import { useAuthStore } from '@/stores/auth.store';
import { IconImage } from '@/components/icons/IconImage';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger, TooltipProvider } from '@/components/ui/tooltip';
import { HeightArea, HeightSelect } from '@/components/shared/AreaHeight';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { LoadError, LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { EmptyState } from '@/components/shared/EmptyState';
import { RowButton } from '@/components/shared/RowButton';
import { cn, formatBytes } from '@/lib/utils';
import { sshProblem } from '@/lib/file-errors';
import { errorReason } from '@/lib/ts-errors';

const ACCEPTED_TYPES = 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml';

function describeUsage(refs: IconUsageRef[], t: TFunction): string {
  return refs
    .map((ref) => `${t(`pages.icons.usage.${ref.kind}`)}: ${ref.name}${ref.id ? ` (#${ref.id})` : ''}`)
    .join(', ');
}

export default function Icons() {
  const { t } = useTranslation();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const canManage = useAuthStore((state) => state.can('icons.manage'));
  const qc = useQueryClient();

  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [deleteTargets, setDeleteTargets] = useState<ServerIcon[] | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const { data: pool, isLoading, error } = useQuery({
    queryKey: ['icons', c, s],
    queryFn: () => iconsApi.list(c!, s!),
    enabled: !!c && !!s,
    retry: false,
  });

  // Usage runs over WebQuery, so it keeps working (and stays useful) even when
  // the SSH-only icon listing above fails.
  const { data: usage, error: usageError } = useQuery({
    queryKey: ['icon-usage', c, s],
    queryFn: () => iconsApi.usage(c!, s!),
    enabled: !!c && !!s,
    retry: false,
  });

  const icons = useMemo(() => {
    const all = pool?.icons ?? [];
    const term = search.trim().toLowerCase();
    if (!term) return all;
    return all.filter((icon) => String(icon.iconId).includes(term) || icon.name.toLowerCase().includes(term));
  }, [pool, search]);

  const iconError = (err: any): string => {
    const ssh = sshProblem(err);
    if (ssh) return t(ssh === 'missing' ? 'pages.icons.unavailableSsh' : 'pages.files.sshConnectFailed');
    return errorReason(err, t);
  };

  const invalidate = useCallback(() => {
    qc.invalidateQueries({ queryKey: ['icons', c, s] });
    qc.invalidateQueries({ queryKey: ['icon-usage', c, s] });
  }, [qc, c, s]);

  const uploadMutation = useMutation({
    mutationFn: async (files: File[]) => {
      const results = [];
      for (const file of files) {
        results.push(await iconsApi.upload(c!, s!, file));
      }
      return results;
    },
    onSuccess: (results) => {
      const added = results.filter((r) => !r.alreadyExisted).length;
      const duplicates = results.length - added;
      if (added > 0) toast.success(t('pages.icons.uploadedToast', { count: added }));
      if (duplicates > 0) toast.info(t('pages.icons.duplicateToast', { count: duplicates }));
      invalidate();
    },
    onError: (err: any) => {
      toast.error(t('pages.icons.uploadFailed'), { description: iconError(err) });
    },
  });

  const preview = useBulkPreview();
  const needsPreview = (deleteTargets?.length ?? 0) > 1 && !preview.outcomes;
  const deleteMutation = useMutation({
    mutationFn: (iconIds: number[]) =>
      iconIds.length === 1
        ? iconsApi.delete(c!, s!, iconIds[0]).then((): BulkResult => ({ outcomes: [{ id: iconIds[0], name: String(iconIds[0]), status: 'ok' }] }))
        : iconsApi.bulkDelete(c!, s!, iconIds),
    onSuccess: ({ outcomes }) => {
      reportBulk(t('pages.icons.deleteSelected'), t('pages.icons.deletedToast', { count: outcomes.length }), outcomes);
      setDeleteTargets(null);
      preview.reset();
      setSelected(new Set());
      invalidate();
    },
    onError: (err: any) => {
      toast.error(t('pages.icons.deleteFailed'), { description: iconError(err) });
    },
  });

  const handleFiles = useCallback(
    (fileList: FileList | null) => {
      if (!fileList || fileList.length === 0) return;
      const files = Array.from(fileList);
      const max = pool?.maxFileSize;
      const tooLarge = max ? files.filter((f) => f.size > max) : [];
      if (tooLarge.length > 0) {
        toast.error(t('pages.icons.tooLargeToast', { count: tooLarge.length, size: formatBytes(max!) }));
      }
      const accepted = max ? files.filter((f) => f.size <= max) : files;
      if (accepted.length > 0) uploadMutation.mutate(accepted);
    },
    [pool, uploadMutation],
  );

  const toggleSelected = (iconId: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(iconId)) next.delete(iconId);
      else next.add(iconId);
      return next;
    });
  };

  const selectedIcons = useMemo(
    () => (pool?.icons ?? []).filter((icon) => selected.has(icon.iconId)),
    [pool, selected],
  );

  const usedByTargets = useMemo(() => {
    if (!deleteTargets || !usage) return [] as { icon: ServerIcon; refs: IconUsageRef[] }[];
    return deleteTargets
      .map((icon) => ({ icon, refs: usage[icon.iconId] ?? [] }))
      .filter((entry) => entry.refs.length > 0);
  }, [deleteTargets, usage]);

  if (!c || !s) return <EmptyState icon={ImageIcon} title={t('pages.noServerSelected')} />;

  return (
    <TooltipProvider delayDuration={200}>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <h1 className="text-xl font-semibold">{t('pages.icons.title')}</h1>
            <HeightSelect settingKey="iconsHeight" />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('pages.icons.searchPlaceholder')}
                className="pl-8 h-9 w-56"
              />
            </div>
            {canManage && (
              <Button size="sm" onClick={() => fileInputRef.current?.click()} disabled={uploadMutation.isPending}>
                <Upload className="h-4 w-4 mr-1" />
                {uploadMutation.isPending ? t('pages.icons.uploading') : t('pages.icons.uploadIcons')}
              </Button>
            )}
          </div>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept={ACCEPTED_TYPES}
          multiple
          className="hidden"
          onChange={(e) => {
            handleFiles(e.target.files);
            e.target.value = '';
          }}
        />

        <Card
          className={cn('card-hero', dragging && 'border-primary-text lounge:border-primary-text')}
          onDragOver={(e) => {
            if (!canManage) return;
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            if (!canManage) return;
            e.preventDefault();
            setDragging(false);
            handleFiles(e.dataTransfer.files);
          }}
        >
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-3">
              <CardTitle className="text-xs font-medium text-muted-foreground uppercase tracking-wider flex items-center gap-1.5">
                <ImageIcon className="h-3.5 w-3.5" /> {t('pages.icons.iconPool')}
              </CardTitle>
              <div className="flex items-center gap-2">
                {pool?.maxFileSize ? (
                  <Badge variant="outline" className="text-[10px] font-mono-data">
                    {t('pages.icons.maxSize', { size: formatBytes(pool.maxFileSize) })}
                  </Badge>
                ) : null}
                <Badge variant="secondary" className="text-[10px] font-mono-data">
                  {t('pages.icons.iconCount', { count: icons.length })}
                </Badge>
              </div>
            </div>
          </CardHeader>

          <CardContent className="p-0">
            {selected.size > 0 && (
              <div className="flex items-center justify-between gap-3 px-4 py-2 border-b border-border bg-muted/20">
                <span className="text-xs text-muted-foreground flex items-center gap-1.5">
                  <CheckSquare className="h-3.5 w-3.5" /> {t('pages.icons.selectedCount', { count: selected.size })}
                </span>
                <div className="flex items-center gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())}>
                    <X className="h-3.5 w-3.5 mr-1" /> {t('pages.icons.clear')}
                  </Button>
                  {canManage && (
                    <Button variant="destructive" size="sm" onClick={() => setDeleteTargets(selectedIcons)}>
                      <Trash2 className="h-3.5 w-3.5 mr-1" /> {t('pages.icons.deleteSelected')}
                    </Button>
                  )}
                </div>
              </div>
            )}

            <HeightArea settingKey="iconsHeight" flush>
              {isLoading ? (
                <LoadingSpinner className="min-h-(--area-height)" text={t('common.loading')} />
              ) : error ? (
                <div className="flex flex-col items-center justify-center min-h-(--area-height) gap-3 px-8 py-12">
                  <AlertTriangle className="h-8 w-8 text-amber-700 dark:text-amber-400" />
                  <p className="text-sm font-medium text-foreground">{t('pages.icons.unavailableTitle')}</p>
                  <p className="text-xs text-muted-foreground text-center max-w-md">
                    {iconError(error)}
                  </p>
                </div>
              ) : icons.length === 0 ? (
                <div className="flex items-center justify-center min-h-(--area-height)">
                  <EmptyState
                    icon={ImageIcon}
                    title={search ? t('pages.icons.noMatching') : t('pages.icons.noIcons')}
                    description={
                      search
                        ? t('pages.icons.noMatchingDescription')
                        : canManage
                          ? t('pages.icons.uploadHintAdmin')
                          : t('pages.icons.uploadHintViewer')
                    }
                  />
                </div>
              ) : (
                <>
                  {usageError && !usage && <div className="px-4 pt-4"><LoadError error={usageError} /></div>}
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3 p-4">
                    {icons.map((icon) => {
                      const refs = usage?.[icon.iconId] ?? [];
                      const isSelected = selected.has(icon.iconId);
                      return (
                        <div
                          key={icon.iconId}
                          role="presentation"
                          onClick={() => toggleSelected(icon.iconId)}
                          className={cn(
                            'group relative flex flex-col items-center gap-2 rounded-lg border p-3 cursor-pointer transition-colors',
                            isSelected
                              ? 'border-primary-text bg-primary/5'
                              : 'border-border hover:border-primary/30 hover:bg-muted/20',
                          )}
                        >
                          <div className="flex h-12 w-12 items-center justify-center rounded-md bg-muted/30">
                            <IconImage iconId={icon.iconId} size={32} />
                          </div>
                          <RowButton aria-pressed={isSelected} className="text-[11px] font-mono-data text-foreground max-w-full">
                            #{icon.iconId}
                          </RowButton>
                          <span className="text-[10px] text-muted-foreground font-mono-data">
                            {formatBytes(icon.size)}
                          </span>

                          {refs.length > 0 && (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Badge
                                  variant="secondary"
                                  className="absolute top-1.5 left-1.5 text-[9px] px-1 py-0"
                                >
                                  {t('pages.icons.inUse')}
                                </Badge>
                              </TooltipTrigger>
                              <TooltipContent className="max-w-xs">{describeUsage(refs, t)}</TooltipContent>
                            </Tooltip>
                          )}

                          {canManage && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="absolute top-1 right-1 h-6 w-6 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity"
                              onClick={(e) => {
                                e.stopPropagation();
                                setDeleteTargets([icon]);
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5 text-destructive" />
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </HeightArea>
          </CardContent>
        </Card>

        {canManage && pool && !error && (
          <p className="text-[11px] text-muted-foreground">
            {t('pages.icons.poolFooter')}
            {pool.maxFileSize ? t('pages.icons.poolFooterMaxSize', { size: formatBytes(pool.maxFileSize) }) : ''}
            {pool.canManage ? '' : t('pages.icons.poolFooterNoPermission')}
          </p>
        )}

        <ConfirmDialog
          open={!!deleteTargets}
          onOpenChange={(open) => { if (!open) { setDeleteTargets(null); preview.reset(); } }}
          title={t('pages.icons.deleteTitle', { count: deleteTargets?.length ?? 0 })}
          description={
            usedByTargets.length > 0
              ? t('pages.icons.deleteWarning', {
                  count: usedByTargets.length,
                  list: usedByTargets
                    .map((entry) => `#${entry.icon.iconId} → ${describeUsage(entry.refs, t)}`)
                    .join(' | '),
                })
              : t('pages.icons.deleteDescription')
          }
          confirmLabel={needsPreview ? t('components.bulkResult.preview.check') : t('common.delete')}
          destructive
          loading={deleteMutation.isPending || preview.loading}
          confirmDisabled={preview.empty}
          onConfirm={() => {
            if (!deleteTargets) return;
            const ids = deleteTargets.map((icon) => icon.iconId);
            // Several icons: the first press shows what would happen (R9), the second deletes.
            if (needsPreview) preview.ask(() => iconsApi.bulkDeletePreview(c!, s!, ids), (err: any) => toast.error(t('pages.icons.deleteFailed'), { description: iconError(err) }));
            else deleteMutation.mutate(ids);
          }}
        >
          {preview.outcomes && <BulkPreview outcomes={preview.outcomes} />}
        </ConfirmDialog>
      </div>
    </TooltipProvider>
  );
}
