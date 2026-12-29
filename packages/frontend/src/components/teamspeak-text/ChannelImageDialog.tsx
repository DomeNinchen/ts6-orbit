import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, Folder, Image as ImageIcon } from 'lucide-react';
import { channelBannerUrl, isPreviewableImageName, joinRepositoryPath, type ServerFileEntry } from '@ts6/common';
import { filesApi } from '@/api/files.api';
import { useChannels } from '@/hooks/use-channels';
import { useServerStore } from '@/stores/server.store';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { formatBytes } from '@/lib/utils';

/** Picks a picture from a channel's files; TeamSpeak shows no others inside a text. */
export function ChannelImageDialog({ initialCid, onSelect, onClose, onCloseAutoFocus }: {
  initialCid?: number; onSelect: (address: string) => void; onClose: () => void; onCloseAutoFocus: (e: Event) => void;
}) {
  const { t } = useTranslation();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const { data: channels } = useChannels();
  const [cid, setCid] = useState(initialCid);
  const [path, setPath] = useState('/');
  const { data: files, isLoading, error } = useQuery({
    queryKey: ['files', c, s, cid, path],
    queryFn: () => filesApi.list(c!, s!, cid!, path),
    enabled: !!c && !!s && !!cid,
    retry: false,
    staleTime: 0,
  });
  const shown = (files ?? []).filter((f) => f.isDirectory || isPreviewableImageName(f.name));

  const open = (file: ServerFileEntry) => {
    const target = joinRepositoryPath(path, file.name);
    if (file.isDirectory) setPath(target);
    // The client takes the file from the server it is on, whatever host and port say.
    else onSelect(channelBannerUrl('ts6', '9987', cid!, target));
  };

  return (
    <Dialog open onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="max-w-md" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>{t('components.teamSpeakText.imageTitle')}</DialogTitle>
          <DialogDescription>{t('components.teamSpeakText.imageHint')}</DialogDescription>
        </DialogHeader>
        <div>
          <Label className="text-xs">{t('components.teamSpeakText.imageChannel')}</Label>
          <Select value={cid ? String(cid) : ''} onValueChange={(v) => { setCid(Number(v)); setPath('/'); }}>
            <SelectTrigger className="mt-1" aria-label={t('components.teamSpeakText.imageChannel')}><SelectValue placeholder={t('pages.files.chooseChannelPlaceholder')} /></SelectTrigger>
            <SelectContent>
              {(Array.isArray(channels) ? channels : []).map((ch: any) => <SelectItem key={ch.cid} value={String(ch.cid)}>{ch.channel_name}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        {path !== '/' && (
          <Button type="button" variant="ghost" size="sm" className="justify-start" onClick={() => setPath(path.slice(0, path.lastIndexOf('/')) || '/')}>
            <ChevronLeft className="mr-1 h-4 w-4 shrink-0" /> <span className="truncate">{path}</span>
          </Button>
        )}
        <div className="max-h-64 overflow-y-auto">
          {error ? <LoadError error={error} /> : isLoading ? <PageLoader /> : cid && shown.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">{t('components.teamSpeakText.imageNone')}</p>
          ) : (
            <ul className="space-y-0.5">
              {shown.map((file) => (
                <li key={file.name}>
                  <button type="button" onClick={() => open(file)}
                    className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    {file.isDirectory ? <Folder className="h-4 w-4 shrink-0" /> : <ImageIcon className="h-4 w-4 shrink-0" />}
                    <span className="min-w-0 flex-1 truncate">{file.name}</span>
                    {!file.isDirectory && <span className="shrink-0 text-xs text-muted-foreground">{formatBytes(file.size)}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
