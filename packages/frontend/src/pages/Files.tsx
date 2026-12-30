import { useState, useMemo, useRef, useEffect, type DragEvent } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { checkFileName, isPreviewableImageName, joinRepositoryPath, type ServerFileEntry } from '@ts6/common';
import { filesApi, type FileRemoved } from '@/api/files.api';
import { channelsApi } from '@/api/channels.api';
import { useAuthStore } from '@/stores/auth.store';
import { useServerStore } from '@/stores/server.store';
import { useTransfers } from '@/stores/transfers.store';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { HeightArea, HeightSelect } from '@/components/shared/AreaHeight';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { LoadError, LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { EmptyState } from '@/components/shared/EmptyState';
import { RowButton } from '@/components/shared/RowButton';
import { TransferPanel } from '@/components/files/TransferPanel';
import { UploadConflictDialog } from '@/components/files/UploadConflictDialog';
import { UploadDialog } from '@/components/files/UploadDialog';
import { ImagePreviewDialog } from '@/components/files/ImagePreviewDialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn, formatBytes } from '@/lib/utils';
import { fileErrorMessage, pathProblemMessage } from '@/lib/file-errors';
import { dragCarriesFiles, readDroppedFiles } from '@/lib/dropped-files';
import { MAX_UPLOAD_ITEMS, type PickedItem } from '@/lib/upload-tree';
import {
  FolderOpen, File, Folder, ArrowLeft, FolderPlus, Trash2, Hash, HardDrive, AlertTriangle, FolderInput, Upload, Download, Eye, ImageOff, Loader2, Wallpaper,
} from 'lucide-react';
import { toast } from 'sonner';

export default function Files() {
  const { t, i18n } = useTranslation();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const qc = useQueryClient();

  const [selectedCid, setSelectedCid] = useState<number | null>(null);
  const [currentPath, setCurrentPath] = useState('/');
  const [showMkdir, setShowMkdir] = useState(false);
  const [newDirName, setNewDirName] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<ServerFileEntry | null>(null);
  const [moveTarget, setMoveTarget] = useState<ServerFileEntry | null>(null);
  const [moveTargetCid, setMoveTargetCid] = useState('');
  // The picture to make the banner, while asking whether it may replace an address that is no file here
  const [bannerTarget, setBannerTarget] = useState<ServerFileEntry | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  // The upload window: closed (null), open and empty, or open with the files and folders dropped on the list
  const [uploadItems, setUploadItems] = useState<PickedItem[] | null>(null);
  // A dropped folder is read to the bottom before the window opens, which can take a moment
  const [readingDrop, setReadingDrop] = useState(false);
  // The picture open in the preview window, by name (null: closed)
  const [previewName, setPreviewName] = useState<string | null>(null);

  // Fetch channel list for selector
  const { data: channelData, error: channelsError } = useQuery({
    queryKey: ['channels-for-files', c, s],
    queryFn: () => channelsApi.list(c!, s!),
    enabled: !!c && !!s,
  });

  const channels = useMemo(() => {
    if (!channelData || !Array.isArray(channelData)) return [];
    return channelData.map((ch: any) => ({
      cid: Number(ch.cid),
      name: ch.channel_name,
    }));
  }, [channelData]);

  // Fetch files in selected channel + path. Never served from cache: an upload
  // that finished while another page was open has to show up on return.
  const { data: fileData, isLoading: loadingFiles, error: filesError } = useQuery({
    queryKey: ['files', c, s, selectedCid, currentPath],
    queryFn: () => filesApi.list(c!, s!, selectedCid!, currentPath),
    enabled: !!c && !!s && !!selectedCid,
    retry: false,
    staleTime: 0,
  });

  const canSetBanner = useAuthStore((state) => state.can('channels.edit'));
  const { data: banner, error: bannerError } = useQuery({
    queryKey: ['files-banner', c, s, selectedCid],
    queryFn: () => filesApi.banner(c!, s!, selectedCid!),
    enabled: !!c && !!s && !!selectedCid,
    retry: false,
    staleTime: 0,
  });
  /** Is this file the channel's banner, or the folder that holds it? */
  const holdsBanner = (entry: ServerFileEntry | null) => {
    if (!entry || !banner?.path) return false;
    const path = joinRepositoryPath(currentPath, entry.name);
    return banner.path === path || (entry.isDirectory && banner.path.startsWith(`${path}/`));
  };

  const { data: limits } = useQuery({
    queryKey: ['files-limits', c, s],
    queryFn: () => filesApi.limits(c!, s!),
    enabled: !!c && !!s,
    staleTime: 5 * 60_000,
  });

  const files: ServerFileEntry[] = useMemo(() => {
    if (!fileData || !Array.isArray(fileData)) return [];
    // Directories first, then alphabetical
    return [...fileData].sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }, [fileData]);

  // A picture gets a preview when its name says so and it is small enough; the
  // backend decides again by looking at the bytes, so the name is only a hint
  const previewMax = limits?.previewMaxBytes;
  const canPreview = (file: ServerFileEntry) =>
    !file.isDirectory && previewMax !== undefined && file.size > 0 && file.size <= previewMax && isPreviewableImageName(file.name);
  const images = useMemo(
    () => files.filter(canPreview),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [files, previewMax],
  );
  // Another channel or folder: the picture of the old one is not part of this list
  useEffect(() => setPreviewName(null), [c, s, selectedCid, currentPath]);

  const mkdirMutation = useMutation({
    mutationFn: (dirname: string) => filesApi.createDir(c!, s!, selectedCid!, dirname),
    onSuccess: () => {
      toast.success(t('pages.files.directoryCreated'));
      setShowMkdir(false);
      setNewDirName('');
      qc.invalidateQueries({ queryKey: ['files', c, s, selectedCid, currentPath] });
    },
    onError: (err, dirname) => toast.error(t('pages.files.directoryCreateFailed'), { description: fileErrorMessage(err, t, dirname) }),
  });

  const refreshBanner = () => qc.invalidateQueries({ queryKey: ['files-banner', c, s, selectedCid] });
  const afterRemoval = ({ banner: outcome, reason }: FileRemoved) => {
    if (outcome === 'cleared') toast.info(t('pages.files.banner.cleared'));
    if (outcome === 'failed') toast.warning(t('pages.files.banner.clearFailed'), { description: fileErrorMessage({ response: { data: reason } }, t) });
    void refreshBanner();
  };

  const bannerMutation = useMutation({
    mutationFn: (file: ServerFileEntry) => filesApi.setBanner(c!, s!, selectedCid!, joinRepositoryPath(currentPath, file.name)),
    onSuccess: (_result, file) => {
      toast.success(t('pages.files.banner.done', { name: file.name }));
      setBannerTarget(null);
      void refreshBanner();
    },
    onError: (err, file) => toast.error(fileErrorMessage(err, t, file.name)),
  });
  // Another file of this channel can be made the banner again with one click; an address from elsewhere would be lost
  const makeBanner = (file: ServerFileEntry) => {
    if (banner?.url && !banner.path) setBannerTarget(file);
    else bannerMutation.mutate(file);
  };
  const removeBannerMutation = useMutation({
    mutationFn: (file: ServerFileEntry) => filesApi.removeBanner(c!, s!, selectedCid!, joinRepositoryPath(currentPath, file.name)),
    onSuccess: ({ banner: outcome }) => {
      if (outcome === 'cleared') toast.success(t('pages.files.banner.cleared'));
      else toast.info(t('pages.files.banner.noLonger'));
      void refreshBanner();
    },
    onError: (err, file) => toast.error(fileErrorMessage(err, t, file.name)),
  });

  const deleteMutation = useMutation({
    mutationFn: (name: string) => filesApi.delete(c!, s!, selectedCid!, name),
    onSuccess: (result) => {
      toast.success(t('pages.files.fileDeleted'));
      setDeleteTarget(null);
      afterRemoval(result);
      qc.invalidateQueries({ queryKey: ['files', c, s, selectedCid, currentPath] });
    },
    onError: (err, name) => toast.error(t('pages.files.fileDeleteFailed'), { description: fileErrorMessage(err, t, name) }),
  });

  const moveMutation = useMutation({
    mutationFn: ({ name, targetCid }: { name: string; targetCid: number }) => filesApi.move(c!, s!, selectedCid!, name, targetCid),
    onSuccess: (result) => {
      toast.success(t('pages.files.fileMoved'));
      afterRemoval(result);
      setMoveTarget(null);
      setMoveTargetCid('');
      qc.invalidateQueries({ queryKey: ['files', c, s, selectedCid, currentPath] });
    },
    onError: (err, { name }) => toast.error(t('pages.files.fileMoveFailed'), { description: fileErrorMessage(err, t, name) }),
  });

  // A download is a link the browser opens itself, so the file streams straight
  // to disk and the browser's own download list shows the progress. A folder
  // comes as one ZIP, packed on the way; it is the link that is made first (the
  // backend looks through the folder to say how large the ZIP will be, which can
  // take a moment for a big one).
  const downloadMutation = useMutation({
    mutationFn: (entry: ServerFileEntry) =>
      filesApi.createDownloadLink(c!, s!, selectedCid!, joinRepositoryPath(currentPath, entry.name)),
    onSuccess: (link) => {
      const anchor = document.createElement('a');
      anchor.href = link.url;
      anchor.download = link.name;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      toast.success(
        link.files
          ? t('pages.files.downloadFolderStarted', { name: link.name, count: link.files, size: formatBytes(link.size) })
          : t('pages.files.downloadStarted', { name: link.name }),
      );
    },
    onError: (err: any, entry) => {
      // The backend refuses a folder that cannot be a ZIP (see ArchiveLimitError): too many files or folders,
      // nested too deeply, or over 4 GiB. fileErrorMessage would call any 413 "the file is larger than the upload limit".
      if (entry.isDirectory && err?.response?.status === 413 && typeof err.response.data === 'object') {
        toast.error(t('pages.files.errors.folderTooLarge'));
        return;
      }
      toast.error(fileErrorMessage(err, t, entry.name));
    },
  });
  const downloading = (entry: ServerFileEntry) => downloadMutation.isPending && downloadMutation.variables?.name === entry.name;

  const uploadTarget = useMemo(
    () => (c && s && selectedCid ? { configId: c, sid: s, cid: selectedCid, directory: currentPath } : null),
    [c, s, selectedCid, currentPath],
  );
  const selectedChannelName = channels.find((ch) => ch.cid === selectedCid)?.name ?? '';

  // The listing is refreshed whenever another upload into it completes
  // (a file of an uploaded folder is also "here" for the folder the upload started in, where the new folder shows up)
  const uploadsDoneHere = useTransfers(
    (state) => state.uploads.filter((item) => (
      item.status === 'done' && item.configId === c && item.sid === s && item.cid === selectedCid
      && (item.directory === currentPath || item.root === currentPath)
    )).length,
  );
  useEffect(() => {
    if (uploadsDoneHere > 0) qc.invalidateQueries({ queryKey: ['files', c, s, selectedCid, currentPath] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uploadsDoneHere]);

  const navigateTo = (entry: ServerFileEntry) => {
    if (entry.isDirectory) setCurrentPath(joinRepositoryPath(currentPath, entry.name));
    else if (canPreview(entry)) setPreviewName(entry.name);
  };

  const goUp = () => {
    if (currentPath === '/') return;
    const parts = currentPath.split('/').filter(Boolean);
    parts.pop();
    setCurrentPath(parts.length === 0 ? '/' : '/' + parts.join('/'));
  };

  const dirNameProblem = newDirName.trim() ? checkFileName(newDirName.trim()) : null;

  const handleMkdir = () => {
    const name = newDirName.trim();
    if (!name || checkFileName(name)) return;
    mkdirMutation.mutate(joinRepositoryPath(currentPath, name));
  };

  const handleDelete = () => {
    if (!deleteTarget) return;
    deleteMutation.mutate(joinRepositoryPath(currentPath, deleteTarget.name));
  };

  const handleMove = () => {
    if (!moveTarget || !moveTargetCid) return;
    moveMutation.mutate({ name: joinRepositoryPath(currentPath, moveTarget.name), targetCid: Number(moveTargetCid) });
  };

  const handleDrop = (event: DragEvent) => {
    if (!dragCarriesFiles(event)) return;
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    if (!selectedCid) return;

    setReadingDrop(true);
    readDroppedFiles(event)
      .then(({ items, tooMany }) => {
        if (tooMany) toast.error(t('pages.files.uploadDialog.tooMany', { max: MAX_UPLOAD_ITEMS }));
        // What was dropped goes into the upload window, where it can be looked over before it is sent
        else if (items.length > 0) setUploadItems(items);
      })
      .catch((err) => toast.error(t('pages.files.uploadDialog.readFailed'), { description: err?.message }))
      .finally(() => setReadingDrop(false));
  };

  const formatDate = (ms: number) => {
    if (!ms) return '-';
    return new Date(ms).toLocaleDateString(i18n.language, {
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit',
    });
  };

  // Breadcrumb parts
  const pathParts = currentPath.split('/').filter(Boolean);

  if (!c || !s) return <EmptyState icon={FolderOpen} title={t('pages.noServerSelected')} />;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h1 className="text-xl font-semibold">{t('pages.files.title')}</h1>
          <HeightSelect settingKey="filesHeight" />
        </div>
        {selectedCid && (
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => setShowMkdir(true)}>
              <FolderPlus className="h-4 w-4 mr-1" /> {t('pages.files.newFolder')}
            </Button>
            <Button size="sm" onClick={() => setUploadItems([])}>
              <Upload className="h-4 w-4 mr-1" /> {t('pages.files.uploadFiles')}
            </Button>
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Channel Selector */}
        <Card className="card-hero lg:col-span-3">
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground uppercase tracking-wider flex items-center gap-1.5">
              <Hash className="h-3.5 w-3.5" /> {t('pages.files.channels')}
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <HeightArea settingKey="filesHeight" flush>
              <div className="p-2 space-y-0.5">
                {channels.map((ch) => (
                  <button
                    key={ch.cid}
                    onClick={() => { setSelectedCid(ch.cid); setCurrentPath('/'); }}
                    className={cn(
                      'w-full text-left px-2.5 py-1.5 rounded-md text-sm transition-colors truncate',
                      selectedCid === ch.cid
                        ? 'bg-primary/10 text-primary shadow-[inset_2px_0_0_var(--color-primary-text)]'
                        : 'text-foreground hover:bg-muted/50',
                    )}
                  >
                    {ch.name}
                  </button>
                ))}
                {channelsError && !channelData ? <LoadError error={channelsError} /> : channels.length === 0 && (
                  <p className="text-xs text-muted-foreground text-center py-4">{t('pages.files.noChannels')}</p>
                )}
              </div>
            </HeightArea>
          </CardContent>
        </Card>

        {/* File List */}
        <Card
          className={cn('card-hero lg:col-span-9 relative', dragging && 'border-primary-text')}
          onDragEnter={(e) => {
            if (!selectedCid || !dragCarriesFiles(e)) return;
            e.preventDefault();
            dragDepth.current++;
            setDragging(true);
          }}
          onDragOver={(e) => {
            if (!selectedCid || !dragCarriesFiles(e)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }}
          onDragLeave={(e) => {
            if (!selectedCid || !dragCarriesFiles(e)) return;
            dragDepth.current = Math.max(0, dragDepth.current - 1);
            if (dragDepth.current === 0) setDragging(false);
          }}
          onDrop={handleDrop}
        >
          {dragging && (
            <div className="absolute inset-0 z-10 flex items-center justify-center gap-2 bg-primary/10 border-2 border-dashed border-primary-text text-sm font-medium text-primary pointer-events-none">
              <Upload className="h-5 w-5" /> {t('pages.files.dropToUpload')}
            </div>
          )}
          {readingDrop && (
            <div className="absolute inset-0 z-10 flex items-center justify-center gap-2 bg-background/70 text-sm font-medium text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> {t('pages.files.uploadDialog.reading')}
            </div>
          )}
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                {selectedCid && currentPath !== '/' && (
                  <Button variant="ghost" size="icon" className="h-7 w-7" onClick={goUp}>
                    <ArrowLeft className="h-3.5 w-3.5" />
                  </Button>
                )}
                <div className="flex items-center gap-1 text-xs text-muted-foreground">
                  <HardDrive className="h-3.5 w-3.5" />
                  <button onClick={() => setCurrentPath('/')} className="hover:text-foreground transition-colors">/</button>
                  {pathParts.map((part, i) => (
                    <span key={i} className="flex items-center gap-1">
                      <span>/</span>
                      <button
                        onClick={() => setCurrentPath('/' + pathParts.slice(0, i + 1).join('/'))}
                        className="hover:text-foreground transition-colors"
                      >
                        {part}
                      </button>
                    </span>
                  ))}
                </div>
              </div>
              {selectedCid && (
                <Badge variant="secondary" className="text-[10px] font-mono-data">
                  {t('pages.files.itemCount', { count: files.length })}
                </Badge>
              )}
            </div>
          </CardHeader>
          <CardContent className="p-0">
            <HeightArea settingKey="filesHeight" flush>
              {!selectedCid ? (
                <div className="flex items-center justify-center min-h-(--area-height) py-12">
                  <p className="text-sm text-muted-foreground">{t('pages.files.selectChannelHint')}</p>
                </div>
              ) : loadingFiles ? (
                <LoadingSpinner className="min-h-(--area-height)" text={t('common.loading')} />
              ) : filesError ? (
                <div className="flex flex-col items-center justify-center min-h-(--area-height) gap-3 px-8 py-12">
                  <AlertTriangle className="h-8 w-8 text-amber-700 dark:text-amber-400" />
                  <p className="text-sm font-medium text-foreground">{t('pages.files.unavailableTitle')}</p>
                  <p className="text-xs text-muted-foreground text-center max-w-md">
                    {fileErrorMessage(filesError, t)}
                  </p>
                  {typeof (filesError as any)?.response?.data?.code === 'number' && (
                    <p className="text-[10px] text-muted-foreground mt-1">{t('pages.files.ts3ErrorCode', { code: (filesError as any).response.data.code })}</p>
                  )}
                </div>
              ) : (
                <>
                  {/* File table header */}
                  <div className="grid grid-cols-12 gap-2 px-4 py-2 text-[10px] text-muted-foreground uppercase tracking-wider border-b border-border">
                    <div className="col-span-5">{t('pages.files.colName')}</div>
                    <div className="col-span-2 text-right">{t('pages.files.colSize')}</div>
                    <div className="col-span-3">{t('pages.files.colModified')}</div>
                    <div className="col-span-2"></div>
                  </div>

                  {bannerError && !banner && <div className="px-4 py-2"><LoadError error={bannerError} /></div>}
                  {files.length === 0 ? (
                    <div className="flex items-center justify-center min-h-[calc(var(--area-height)-2.25rem)]">
                      <EmptyState icon={FolderOpen} title={t('pages.files.emptyDirectory')} description={t('pages.files.emptyDirectoryDescription')} />
                    </div>
                  ) : (
                    <div className="@container divide-y divide-border/50">
                      {files.map((file) => (
                        <div
                          key={file.name}
                          className={cn(
                            'grid grid-cols-12 gap-2 px-4 py-2 text-sm items-center group hover:bg-muted/20 transition-colors',
                            (file.isDirectory || canPreview(file)) && 'cursor-pointer',
                          )}
                          role="presentation"
                          onClick={() => navigateTo(file)}
                        >
                          <div className="col-span-5 flex items-center gap-2 truncate">
                            {file.isDirectory ? (
                              <Folder className="h-4 w-4 text-primary shrink-0" />
                            ) : (
                              <File className="h-4 w-4 text-muted-foreground shrink-0" />
                            )}
                            {file.isDirectory || canPreview(file) ? (
                              <RowButton>{file.name}</RowButton>
                            ) : (
                              <span className="truncate">{file.name}</span>
                            )}
                            {holdsBanner(file) && (
                              <Badge
                                variant="secondary"
                                className="text-[10px] shrink-0 px-1 lg:px-2"
                                title={file.isDirectory ? t('pages.files.banner.badgeFolder') : t('pages.files.banner.badge')}
                              >
                                <Wallpaper className="h-3 w-3 lg:hidden" />
                                <span className="sr-only lg:not-sr-only">
                                  {file.isDirectory ? t('pages.files.banner.badgeFolder') : t('pages.files.banner.badge')}
                                </span>
                              </Badge>
                            )}
                          </div>
                          <div className="col-span-2 text-right text-xs text-muted-foreground font-mono-data">
                            {file.isDirectory ? '-' : formatBytes(file.size)}
                          </div>
                          <div className="col-span-3 text-xs text-muted-foreground font-mono-data">
                            {formatDate(file.modified)}
                          </div>
                          {/* Hover alone would hide them from keyboard and touch users; without a mouse, or in a list too narrow for them, they get a line of their own */}
                          <div
                            className={cn(
                              'col-span-2 @max-2xl:col-span-12 [@media(hover:none)]:col-span-12 flex justify-end gap-0.5 transition-opacity',
                              'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 @max-2xl:opacity-100 [@media(hover:none)]:opacity-100',
                              downloading(file) && 'opacity-100',
                            )}
                          >
                            {canSetBanner && banner && !file.isDirectory && isPreviewableImageName(file.name) && !holdsBanner(file) && (
                              <button
                                onClick={(e) => { e.stopPropagation(); makeBanner(file); }}
                                disabled={bannerMutation.isPending}
                                className="p-1 rounded-sm hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
                                title={t('pages.files.banner.make')}
                              >
                                <Wallpaper className="h-3.5 w-3.5" />
                              </button>
                            )}
                            {canSetBanner && !file.isDirectory && holdsBanner(file) && (
                              <button
                                onClick={(e) => { e.stopPropagation(); removeBannerMutation.mutate(file); }}
                                disabled={removeBannerMutation.isPending}
                                className="p-1 rounded-sm hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
                                title={t('pages.files.banner.remove')}
                              >
                                <ImageOff className="h-3.5 w-3.5" />
                              </button>
                            )}
                            {canPreview(file) && (
                              <button
                                onClick={(e) => { e.stopPropagation(); setPreviewName(file.name); }}
                                className="p-1 rounded-sm hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
                                title={t('pages.files.preview.title')}
                              >
                                <Eye className="h-3.5 w-3.5" />
                              </button>
                            )}
                            <button
                              onClick={(e) => { e.stopPropagation(); downloadMutation.mutate(file); }}
                              disabled={downloadMutation.isPending}
                              className="p-1 rounded-sm hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
                              title={file.isDirectory ? t('pages.files.downloadFolder') : t('pages.files.download')}
                            >
                              {downloading(file) ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                            </button>
                            {!file.isDirectory && (
                              <button
                                onClick={(e) => { e.stopPropagation(); setMoveTarget(file); setMoveTargetCid(''); }}
                                className="p-1 rounded-sm hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
                                title={t('pages.files.moveToAnotherChannel')}
                              >
                                <FolderInput className="h-3.5 w-3.5" />
                              </button>
                            )}
                            <button
                              onClick={(e) => { e.stopPropagation(); setDeleteTarget(file); }}
                              className="p-1 rounded-sm hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition-colors"
                              title={t('common.delete')}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </HeightArea>
          </CardContent>
        </Card>
      </div>

      <TransferPanel configId={c} sid={s} />

      {/* Limits notice */}
      {limits && (
        <p className="text-xs text-muted-foreground text-center">
          {t('pages.files.uploadLimitNotice', { size: formatBytes(limits.maxUploadBytes) })}
        </p>
      )}

      <UploadConflictDialog />
      {uploadTarget && (
        <ImagePreviewDialog
          configId={uploadTarget.configId}
          sid={uploadTarget.sid}
          cid={uploadTarget.cid}
          directory={currentPath}
          images={images}
          current={previewName}
          onChange={setPreviewName}
          onClose={() => setPreviewName(null)}
          onDownload={(entry) => downloadMutation.mutate(entry)}
        />
      )}
      {uploadTarget && (
        <UploadDialog
          open={uploadItems !== null}
          initialItems={uploadItems ?? []}
          target={uploadTarget}
          channelName={selectedChannelName}
          maxUploadBytes={limits?.maxUploadBytes}
          onClose={() => setUploadItems(null)}
        />
      )}

      {/* Create Directory Dialog */}
      <Dialog open={showMkdir} onOpenChange={setShowMkdir}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('pages.files.createDirectory')}</DialogTitle></DialogHeader>
          <div>
            <Label className="text-xs">{t('pages.files.directoryName')}</Label>
            <Input value={newDirName} onChange={(e) => setNewDirName(e.target.value)} placeholder={t('pages.files.newFolderPlaceholder')} autoFocus />
            {dirNameProblem && <p className="text-xs text-destructive mt-1">{pathProblemMessage(dirNameProblem, t)}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowMkdir(false)}>{t('common.cancel')}</Button>
            <Button onClick={handleMkdir} disabled={mkdirMutation.isPending || !newDirName.trim() || !!dirNameProblem}>{t('common.create')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Move File Dialog */}
      <Dialog open={!!moveTarget} onOpenChange={(v) => !v && setMoveTarget(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('pages.files.moveTitle', { name: moveTarget?.name })}</DialogTitle></DialogHeader>
          <p className="text-[11px] text-muted-foreground">{t('pages.files.moveHint')}</p>
          {holdsBanner(moveTarget) && <BannerWarning />}
          <div>
            <Label className="text-xs">{t('pages.files.targetChannel')}</Label>
            <Select value={moveTargetCid} onValueChange={setMoveTargetCid}>
              <SelectTrigger className="mt-1"><SelectValue placeholder={t('pages.files.chooseChannelPlaceholder')} /></SelectTrigger>
              <SelectContent>
                {channels.filter((ch) => ch.cid !== selectedCid).map((ch) => (
                  <SelectItem key={ch.cid} value={String(ch.cid)}>{ch.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setMoveTarget(null)}>{t('common.cancel')}</Button>
            <Button onClick={handleMove} disabled={!moveTargetCid || moveMutation.isPending}>
              <FolderInput className="h-4 w-4 mr-1" /> {t('pages.files.move')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirm */}
      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={() => setDeleteTarget(null)}
        title={deleteTarget?.isDirectory ? t('pages.files.deleteFolderTitle') : t('pages.files.deleteFileTitle')}
        description={deleteTarget?.isDirectory
          ? t('pages.files.deleteFolderDescription', { name: deleteTarget?.name })
          : t('pages.files.deleteFileDescription', { name: deleteTarget?.name })}
        confirmLabel={t('common.delete')}
        destructive
        onConfirm={handleDelete}
        loading={deleteMutation.isPending}
      >
        {holdsBanner(deleteTarget) && <BannerWarning />}
      </ConfirmDialog>

      {/* Replace a banner that is not a file of this channel */}
      <ConfirmDialog
        open={!!bannerTarget}
        onOpenChange={() => setBannerTarget(null)}
        title={t('pages.files.banner.replaceTitle')}
        description={t('pages.files.banner.replaceDescription', { name: bannerTarget?.name })}
        confirmLabel={t('pages.files.banner.replace')}
        onConfirm={() => bannerTarget && bannerMutation.mutate(bannerTarget)}
        loading={bannerMutation.isPending}
      >
        <p className="text-xs font-mono-data break-all">{banner?.url}</p>
      </ConfirmDialog>
    </div>
  );
}

/** Said before the banner's file leaves the channel, whichever way. */
function BannerWarning() {
  const { t } = useTranslation();
  return (
    <p className="flex items-start gap-2 text-xs">
      <AlertTriangle className="h-4 w-4 text-amber-700 dark:text-amber-400 shrink-0" /> {t('pages.files.banner.removeWarning')}
    </p>
  );
}
