import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { UserSettingKey, UserSettings } from '@ts6/common';
import { userSettingsApi } from '@/api/user-settings.api';
import i18n from '@/lib/i18n';
import { queryClient } from '@/lib/query-client';
import { errorReason } from '@/lib/ts-errors';
import { useAuthStore } from '@/stores/auth.store';

// Keyed by user id: logging out does not clear the query cache, so the next
// account signing in in the same tab must not be handed these.
const settingsKey = (userId: number | undefined) => ['user-settings', userId];

/** The signed-in user's settings, as stored on their account. */
export function useUserSettings() {
  const userId = useAuthStore((s) => s.user?.id);
  return useQuery({
    queryKey: settingsKey(userId),
    queryFn: userSettingsApi.get,
    enabled: userId !== undefined,
  });
}

/** Stores one setting; `null` deletes it, so the default applies again. */
export function useSaveUserSetting<K extends UserSettingKey>(key: K) {
  const queryClient = useQueryClient();
  const userId = useAuthStore((s) => s.user?.id);
  return useMutation({
    mutationFn: (value: NonNullable<UserSettings[K]> | null) =>
      value === null ? userSettingsApi.reset(key) : userSettingsApi.set(key, value),
    // Written into the cache right away rather than refetched, so the page never shows the old value in between.
    onSuccess: (_data, value) =>
      queryClient.setQueryData<UserSettings>(settingsKey(userId), (old) => {
        const next: UserSettings = { ...old };
        if (value === null) delete next[key];
        else next[key] = value as UserSettings[K];
        return next;
      }),
  });
}

let saving: Promise<void> = Promise.resolve();

/**
 * The same from outside a component, for values that live in a store and may change with every click: one request
 * after the other, each with what `read` returns by then, so the account ends up with the latest value.
 */
export function saveLatestUserSetting<K extends UserSettingKey>(key: K, read: () => NonNullable<UserSettings[K]>) {
  const userId = useAuthStore.getState().user?.id;
  if (userId === undefined) return;
  const queryKey = settingsKey(userId);
  saving = saving.then(async () => {
    if (useAuthStore.getState().user?.id !== userId) return; // signed out meanwhile: no longer this user's to store
    await queryClient.cancelQueries({ queryKey }); // an answer still under way may hold the old value
    try {
      await userSettingsApi.set(key, read());
      // `read` again: the next click may already have changed it, and the old value must not come back.
      queryClient.setQueryData<UserSettings>(queryKey, (old) => old && { ...old, [key]: read() });
    } catch (err) {
      toast.error(i18n.t('pages.settings.webgui.saveFailed'), { description: errorReason(err, i18n.t) });
    }
    // The request cancelled above was the first one: ask again.
    if (!queryClient.getQueryData(queryKey)) void queryClient.invalidateQueries({ queryKey });
  });
}
