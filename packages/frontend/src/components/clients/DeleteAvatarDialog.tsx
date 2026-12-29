import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useDeleteAvatar } from '@/hooks/use-avatars';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { errorReason } from '@/lib/ts-errors';
import { ClientAvatar } from './ClientAvatar';

export interface AvatarOwner { cldbid: number; uid: string; name: string }

export function DeleteAvatarDialog({ owner, onClose }: { owner: AvatarOwner | null; onClose: () => void }) {
  const { t } = useTranslation();
  const remove = useDeleteAvatar();
  return (
    <ConfirmDialog
      open={owner !== null}
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={t('components.clientAvatar.deleteTitle')}
      description={t('components.clientAvatar.deleteDescription', { name: owner?.name })}
      confirmLabel={t('components.clientAvatar.delete')}
      destructive
      loading={remove.isPending}
      onConfirm={() => remove.mutate(owner!.cldbid, {
        onSuccess: () => { toast.success(t('components.clientAvatar.deleted', { name: owner!.name })); onClose(); },
        onError: (err) => toast.error(t('components.clientAvatar.deleteFailed'), { description: errorReason(err, t) }),
      })}
    >
      {owner && <div className="flex justify-center py-2"><ClientAvatar uid={owner.uid} name={owner.name} size={96} alt={t('components.clientAvatar.alt', { name: owner.name })} /></div>}
    </ConfirmDialog>
  );
}
