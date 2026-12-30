import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Loader2, Rocket } from 'lucide-react';
import type { MusicBotSummary } from '@ts6/common';
import { musicBotsApi } from '@/api/music.api';
import type { LibraryTemplate } from '@/api/bots.api';
import { useNewBotTarget } from '@/hooks/use-music-bots';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from '@/components/ui/dialog';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { LibraryList, type BulkActions } from '@/components/templates/LibraryList';
import { errorReason } from '@/lib/ts-errors';

// Music bot templates (#556): a bot's settings, avatar and autoplay station saved for the whole instance and
// deployed like a copy onto another server (new identity, no passwords, default channel or playlists).

/** Save a bot as a template: new, or in place of an entry of one's own (next minor version). */
export function SaveMusicTemplateDialog({ bot, onClose }: { bot: MusicBotSummary; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const me = useAuthStore((s) => s.user);
  const { data: entries, error } = useQuery({ queryKey: ['music-bot-templates'], queryFn: musicBotsApi.templates });
  const own = (entries ?? []).filter((e) => me?.role === 'admin' || e.createdById === me?.id);
  const [name, setName] = useState(bot.name);
  const [description, setDescription] = useState('');
  const [replaceId, setReplaceId] = useState('');
  const save = useMutation({
    mutationFn: () => musicBotsApi.saveTemplate({ botId: bot.id, name: name.trim(), description, ...(replaceId ? { replaceId: Number(replaceId) } : {}) }),
    onSuccess: (e) => {
      toast.success(t('components.flowLibrary.saved', { name: e.name, version: e.version }));
      qc.invalidateQueries({ queryKey: ['music-bot-templates'] });
      onClose();
    },
    onError: (err) => toast.error(t('components.flowLibrary.saveFailed'), { description: errorReason(err, t) }),
  });

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t('components.flowLibrary.saveTitle')}</DialogTitle>
          <DialogDescription>{t('pages.musicBots.templates.saveHint')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <Label htmlFor="music-tpl-name" className="text-xs">{t('common.name')}</Label>
            <Input id="music-tpl-name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          {error && !entries && <LoadError error={error} />}
          {own.length > 0 && (
            <div>
              <Label htmlFor="music-tpl-replace" className="text-xs">{t('components.flowLibrary.saveAs')}</Label>
              <Select value={replaceId || '__new'} onValueChange={(v) => setReplaceId(v === '__new' ? '' : v)}>
                <SelectTrigger id="music-tpl-replace"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="__new">{t('components.flowLibrary.saveNew')}</SelectItem>
                  {own.map((e) => <SelectItem key={e.id} value={String(e.id)}>{t('components.flowLibrary.replace', { name: e.name, version: e.version })}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          )}
          <div>
            <Label htmlFor="music-tpl-description" className="text-xs">{t('common.description')}</Label>
            <Textarea id="music-tpl-description" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
          <Button onClick={() => save.mutate()} disabled={!name.trim() || save.isPending}>{t('components.flowLibrary.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The saved bots, in the dialog below and on the page Templates. */
export function MusicTemplateList({ onDeploy, bulk }: { onDeploy?: (e: LibraryTemplate) => void; bulk?: BulkActions }) {
  const { t } = useTranslation();
  return (
    <LibraryList queryKey={['music-bot-templates']} list={musicBotsApi.templates} remove={musicBotsApi.deleteTemplate} empty={t('pages.musicBots.templates.empty')} bulk={bulk}
      confirmDelete={(name) => t('pages.musicBots.templates.confirmDelete', { name })}
      actions={onDeploy && ((e) => (
        <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => onDeploy(e)}>
          <Rocket className="h-3.5 w-3.5 mr-1" /> {t('components.flowLibrary.deploy')}
        </Button>
      ))} />
  );
}

/** The library: deploy onto a connection and voice port the user may use, delete one's own (admin: any). */
export function MusicTemplatesDialog({ servers, serversError, onClose }: { servers: any[]; serversError: Error | null; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [deploying, setDeploying] = useState<LibraryTemplate | null>(null);
  const target = useNewBotTarget();
  const [form, setForm] = useState({ name: '', serverConfigId: '', voicePort: 9987 });

  const deploy = useMutation({
    mutationFn: () => musicBotsApi.deployTemplate(deploying!.id, { name: form.name.trim(), serverConfigId: Number(form.serverConfigId), voicePort: form.voicePort }),
    onSuccess: () => {
      toast.success(t('pages.musicBots.templates.deployed', { name: form.name.trim() }));
      qc.invalidateQueries({ queryKey: ['music-bots'] });
      setDeploying(null);
    },
    onError: (err) => toast.error(t('pages.musicBots.templates.deployFailed'), { description: errorReason(err, t) }),
  });
  const startDeploy = (e: LibraryTemplate) => {
    setForm({ name: e.name, ...target.start });
    setDeploying(e);
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !deploy.isPending) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{deploying ? t('components.flowLibrary.deployTitle') : t('pages.musicBots.templates.title')}</DialogTitle>
          <DialogDescription>{deploying ? t('pages.musicBots.templates.deployHint', { name: deploying.name }) : t('pages.musicBots.templates.hint')}</DialogDescription>
        </DialogHeader>
        {deploying ? (
          <div className="space-y-3">
            <div>
              <Label htmlFor="music-tpl-deploy-name" className="text-xs">{t('pages.musicBots.shared.name')}</Label>
              <Input id="music-tpl-deploy-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            {target.pick && <div>
              <Label htmlFor="music-tpl-deploy-server" className="text-xs">{t('pages.musicBots.botsTab.serverLabel')}</Label>
              <Select value={form.serverConfigId} onValueChange={(v) => setForm({ ...form, ...target.on(v) })}>
                <SelectTrigger id="music-tpl-deploy-server"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {serversError && <LoadError error={serversError} />}
                  {servers.map((s: any) => <SelectItem key={s.id} value={String(s.id)}>{s.name} ({s.host})</SelectItem>)}
                </SelectContent>
              </Select>
            </div>}
            <div>
              <Label htmlFor="music-tpl-deploy-port" className="text-xs">{t('pages.musicBots.botsTab.voicePortLabel')}</Label>
              <Input id="music-tpl-deploy-port" type="number" value={form.voicePort} onChange={(e) => setForm({ ...form, voicePort: Number.parseInt(e.target.value) || 9987 })} placeholder="9987" />
            </div>
            {deploy.isPending && <p className="text-xs text-muted-foreground" role="status">{t('pages.musicBots.botsTab.duplicate.working')}</p>}
          </div>
        ) : (
          <MusicTemplateList onDeploy={startDeploy} />
        )}
        <DialogFooter>
          {deploying ? <>
            <Button variant="outline" onClick={() => setDeploying(null)} disabled={deploy.isPending}>{t('common.back')}</Button>
            <Button onClick={() => deploy.mutate()} disabled={!form.name.trim() || !form.serverConfigId || deploy.isPending}>
              {deploy.isPending && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
              {t('components.flowLibrary.deploy')}
            </Button>
          </> : <Button variant="outline" onClick={onClose}>{t('common.close')}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
