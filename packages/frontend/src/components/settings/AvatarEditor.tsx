import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Trash2, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { USER_AVATAR_MAX_BYTES } from '@ts6/common';
import { userAvatarsApi } from '@/api/user-avatars.api';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { UserAvatar } from '@/components/shared/UserAvatar';
import { toastError } from '@/lib/toast-error';
import { useAuthStore } from '@/stores/auth.store';

const k = 'pages.settings.avatar';

/** A user's profile picture with the buttons to change it: one's own, or as an admin anybody's. Every change is saved at once. */
export function AvatarEditor({ userId, version, name }: { userId: number; version: number | null | undefined; name: string }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const owner = useAuthStore((s) => s.user?.id === userId) ? 'own' : userId;
  const input = useRef<HTMLInputElement>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  // Both tell the version of the picture: /auth/me one's own (useOwnRoleSync), the user list everybody's.
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['auth-me'] }), qc.invalidateQueries({ queryKey: ['users'] })]);
  const upload = useMutation({
    mutationFn: (file: File) => userAvatarsApi.upload(owner, file),
    onSuccess: async () => { await refresh(); toast.success(t(`${k}.saved`)); },
    onError: toastError,
  });
  const remove = useMutation({
    mutationFn: () => userAvatarsApi.remove(owner),
    onSuccess: async () => { await refresh(); toast.success(t(`${k}.removed`)); },
    onError: toastError,
    onSettled: () => setConfirmRemove(false),
  });

  const pick = (file: File | undefined) => {
    if (!file) return;
    if (file.size > USER_AVATAR_MAX_BYTES) toast.error(t('errors.reason.avatarTooLarge'));
    else upload.mutate(file);
  };

  return (
    <div role="group" aria-label={t(`${k}.title`)} className="flex items-center gap-4">
      <UserAvatar userId={userId} version={version} size={64} alt={name} />
      <div className="min-w-0 space-y-2">
        <div className="flex flex-wrap gap-2">
          {/* The value is cleared so that the same file can be chosen again after an error. */}
          <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" className="hidden"
            onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ''; }} />
          <Button type="button" variant="outline" size="sm" onClick={() => input.current?.click()} disabled={upload.isPending}>
            <Upload className="h-3.5 w-3.5 mr-1" /> {t(`${k}.${upload.isPending ? 'uploading' : version != null ? 'change' : 'upload'}`)}
          </Button>
          {version != null && (
            <Button type="button" variant="outline" size="sm" className="text-destructive hover:text-destructive" onClick={() => setConfirmRemove(true)}>
              <Trash2 className="h-3.5 w-3.5 mr-1" /> {t(`${k}.remove`)}
            </Button>
          )}
        </div>
        <p className="text-[11px] text-muted-foreground">{t(`${k}.hint`)}</p>
      </div>
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title={t(`${k}.removeTitle`)}
        description={t(`${k}.removeDescription`)}
        confirmLabel={t(`${k}.remove`)}
        onConfirm={() => remove.mutate()}
        loading={remove.isPending}
        destructive
      />
    </div>
  );
}
