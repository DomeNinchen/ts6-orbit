import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MODERATION_LIMITS, type BulkOutcome, type BulkResult } from '@ts6/common';
import { ArrowRightLeft, Ban, LogOut, MessageSquare, Pencil, Zap } from 'lucide-react';
import { toast } from 'sonner';
import {
  useBulkBanClients, useBulkDescribeClients, useBulkKickClients, useBulkMoveClients, useMessageClient, usePokeClient,
} from '@/hooks/use-clients';
import { useServerStore } from '@/stores/server.store';
import { clientsApi } from '@/api/clients.api';
import { errorReason } from '@/lib/ts-errors';
import { BulkPreview, reportBulk, useBulkPreview } from '@/components/shared/BulkResultDialog';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

/** Measured on TS6: a poke takes at most 100 characters, a private message arrived whole up to 2000. */
export const POKE_MAX = 100;
export const MESSAGE_MAX = 2000;

export interface ClientTarget { clid: number; name: string }
/** move/kick/ban/describe run through the bulk routes (one outcome per client, protected ones skipped); poke/message take one client. */
export type ClientDialogKind = 'move' | 'kick' | 'ban' | 'describe' | 'poke' | 'message';

interface ClientActionDialogProps {
  kind: ClientDialogKind | null;
  targets: ClientTarget[];
  channels: any[];
  channelsError?: Error | null;
  onClose: () => void;
  /** After a bulk action went through (the Clients page clears its selection). */
  onDone?: () => void;
}

/** The client action dialogs shared by the Clients page and the channel tree. */
export function ClientActionDialog({ kind, targets, channels, channelsError, onClose, onDone }: ClientActionDialogProps) {
  const { t } = useTranslation();
  const { selectedConfigId, selectedSid } = useServerStore();
  const bulkMove = useBulkMoveClients();
  const bulkKick = useBulkKickClients();
  const bulkBan = useBulkBanClients();
  const bulkDescribe = useBulkDescribeClients();
  const pokeClient = usePokeClient();
  const messageClient = useMessageClient();

  const [targetChannel, setTargetChannel] = useState('');
  const [reason, setReason] = useState('');
  const [banTime, setBanTime] = useState('3600');
  const [description, setDescription] = useState('');
  const [text, setText] = useState('');

  const clids = targets.map((c) => c.clid);
  const one = targets[0];

  // A client that left meanwhile comes back as "#clid"; the dialog still knows its nickname.
  const nickOf = (o: BulkOutcome) => targets.find((c) => c.clid === o.id)?.name ?? o.name;
  const reportOutcomes = (titleKey: string, okKey: string, { outcomes, undoId }: BulkResult) => {
    reportBulk(t(`pages.clients.${titleKey}`, { count: outcomes.length }), t(`pages.clients.${okKey}`, { count: outcomes.length }),
      outcomes.map((o) => ({ ...o, name: nickOf(o) })),
      { undo: undoId ? { configId: selectedConfigId!, sid: selectedSid!, id: undoId } : undefined });
  };
  // Translates a refusal for a protected target (and known TeamSpeak errors) into the user's language.

  // More than one client: the first press shows what would happen (R9), the second runs it.
  const preview = useBulkPreview();
  const needsPreview = targets.length > 1 && !preview.outcomes;
  const confirmBulk = (action: 'move' | 'kick' | 'ban' | 'describe', body: object, failKey: string, run: () => void) => {
    if (!needsPreview) return run();
    preview.ask(() => clientsApi.bulkPreview(selectedConfigId!, selectedSid!, action, body),
      (err) => toast.error(t(`pages.clients.${failKey}`), { description: errorReason(err, t) }), nickOf);
  };
  const confirmLabel = (label: React.ReactNode) => (needsPreview ? t('components.bulkResult.preview.check') : label);

  const close = () => {
    preview.reset();
    setTargetChannel('');
    setReason('');
    setDescription('');
    setText('');
    onClose();
  };
  const done = () => { onDone?.(); close(); };
  const bulkError = (failKey: string) => (err: any) => toast.error(t(`pages.clients.${failKey}`), { description: errorReason(err, t) });

  return (
    <>
      <Dialog open={kind === 'move'} onOpenChange={(o) => !o && close()}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('pages.clients.moveCount', { count: targets.length })}</DialogTitle></DialogHeader>
          <div>
            <Label className="text-xs">{t('pages.clients.targetChannel')}</Label>
            <Select value={targetChannel} onValueChange={(v) => { setTargetChannel(v); preview.reset(); }}>
              <SelectTrigger className="mt-1"><SelectValue placeholder={t('pages.clients.chooseChannel')} /></SelectTrigger>
              <SelectContent>
                {channelsError && <LoadError error={channelsError} />}
                {channels.map((ch: any) => <SelectItem key={ch.cid} value={String(ch.cid)}>{ch.channel_name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {preview.outcomes && <BulkPreview outcomes={preview.outcomes} />}
          <DialogFooter>
            <Button variant="outline" onClick={close}>{t('common.cancel')}</Button>
            <Button
              disabled={!targetChannel || bulkMove.isPending || preview.loading || preview.empty}
              onClick={() => confirmBulk('move', { clids, cid: Number(targetChannel) }, 'moveFailed', () =>
                bulkMove.mutate({ clids, cid: Number(targetChannel) }, {
                  onSuccess: (result) => { reportOutcomes('moveCount', 'movedCount', result); done(); },
                  onError: bulkError('moveFailed'),
                }))}
            >
              <ArrowRightLeft className="h-4 w-4 mr-1" /> {confirmLabel(t('pages.clients.move'))}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={kind === 'kick'} onOpenChange={(o) => !o && close()}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('pages.clients.kickCount', { count: targets.length })}</DialogTitle></DialogHeader>
          <div>
            <Label className="text-xs">{t('pages.clients.reasonOptional')}</Label>
            <Input value={reason} maxLength={MODERATION_LIMITS.kickReasonMax} onChange={(e) => setReason(e.target.value)} placeholder={t('pages.clients.kickedByAdmin')} className="mt-1" autoFocus />
          </div>
          {preview.outcomes && <BulkPreview outcomes={preview.outcomes} />}
          <DialogFooter>
            <Button variant="outline" onClick={close}>{t('common.cancel')}</Button>
            <Button
              disabled={bulkKick.isPending || preview.loading || preview.empty}
              onClick={() => confirmBulk('kick', { clids }, 'kickFailed', () =>
                bulkKick.mutate({ clids, reasonid: 5, reasonmsg: reason || undefined }, {
                  onSuccess: (result) => { reportOutcomes('kickCount', 'kickedCount', result); done(); },
                  onError: bulkError('kickFailed'),
                }))}
            >
              <LogOut className="h-4 w-4 mr-1" /> {confirmLabel(t('pages.clients.kickFromServer'))}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={kind === 'ban'} onOpenChange={(o) => !o && close()}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('pages.clients.banCount', { count: targets.length })}</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div>
              <Label className="text-xs">{t('pages.clients.durationSeconds')}</Label>
              <Input type="number" value={banTime} onChange={(e) => setBanTime(e.target.value)} className="mt-1" />
            </div>
            <div>
              <Label className="text-xs">{t('pages.bans.reason')}</Label>
              <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t('pages.clients.bannedByAdmin')} className="mt-1" />
            </div>
          </div>
          {preview.outcomes && <BulkPreview outcomes={preview.outcomes} />}
          <DialogFooter>
            <Button variant="outline" onClick={close}>{t('common.cancel')}</Button>
            <Button
              variant="destructive"
              disabled={bulkBan.isPending || preview.loading || preview.empty}
              onClick={() => confirmBulk('ban', { clids }, 'banFailed', () =>
                bulkBan.mutate({ clids, time: Number(banTime) || 0, banreason: reason || undefined }, {
                  onSuccess: (result) => { reportOutcomes('banCount', 'bannedCount', result); done(); },
                  onError: bulkError('banFailed'),
                }))}
            >
              <Ban className="h-4 w-4 mr-1" /> {confirmLabel(t('pages.clients.ban'))}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={kind === 'describe'} onOpenChange={(o) => !o && close()}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('pages.clients.describeCount', { count: targets.length })}</DialogTitle></DialogHeader>
          <div>
            <Label className="text-xs">{t('pages.clients.descriptionApplied')}</Label>
            <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} className="mt-1" maxLength={200} autoFocus />
          </div>
          {preview.outcomes && <BulkPreview outcomes={preview.outcomes} />}
          <DialogFooter>
            <Button variant="outline" onClick={close}>{t('common.cancel')}</Button>
            <Button
              disabled={!description.trim() || bulkDescribe.isPending || preview.loading || preview.empty}
              onClick={() => confirmBulk('describe', { clids, description: description.trim() }, 'descriptionUpdateFailed', () =>
                bulkDescribe.mutate({ clids, description: description.trim() }, {
                  onSuccess: (result) => { reportOutcomes('describeCount', 'descriptionUpdated', result); done(); },
                  onError: bulkError('descriptionUpdateFailed'),
                }))}
            >
              <Pencil className="h-4 w-4 mr-1" /> {confirmLabel(t('common.save'))}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={kind === 'poke' && !!one} onOpenChange={(o) => !o && close()}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('pages.clients.pokeName', { name: one?.name })}</DialogTitle></DialogHeader>
          <div>
            <Label className="text-xs">{t('pages.messages.message')}</Label>
            <Input value={text} onChange={(e) => setText(e.target.value)} placeholder={t('pages.clients.pokePlaceholder')} maxLength={POKE_MAX} autoFocus />
            <p className="mt-1 text-right text-[11px] text-muted-foreground font-mono-data">{text.length}/{POKE_MAX}</p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={close}>{t('common.cancel')}</Button>
            <Button disabled={!text || pokeClient.isPending} onClick={() => {
              const { name } = one;
              pokeClient.mutate({ clid: one.clid, msg: text }, {
                onSuccess: () => toast.success(t('pages.clients.pokedName', { name })),
                onError: (err: any) => toast.error(t('pages.clients.pokeFailed'), { description: errorReason(err, t) }),
              });
              close();
            }}>
              <Zap className="h-4 w-4 mr-1" /> {t('pages.clients.poke')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={kind === 'message' && !!one} onOpenChange={(o) => !o && close()}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('pages.clients.messageName', { name: one?.name })}</DialogTitle></DialogHeader>
          <div>
            <Label className="text-xs">{t('pages.messages.message')}</Label>
            <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} maxLength={MESSAGE_MAX} className="mt-1" autoFocus />
            <p className="mt-1 text-right text-[11px] text-muted-foreground font-mono-data">{text.length}/{MESSAGE_MAX}</p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={close}>{t('common.cancel')}</Button>
            <Button disabled={!text.trim() || messageClient.isPending} onClick={() => {
              const { name } = one;
              messageClient.mutate({ clid: one.clid, msg: text }, {
                onSuccess: () => { toast.success(t('pages.clients.messageSent', { name })); close(); },
                onError: (err: any) => toast.error(t('pages.clients.messageFailed'), { description: errorReason(err, t) }),
              });
            }}>
              <MessageSquare className="h-4 w-4 mr-1" /> {t('pages.clients.send')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
