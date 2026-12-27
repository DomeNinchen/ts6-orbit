import { useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { AccentPreset, BaseTheme, Design } from '@ts6/common';
import { settingsApi } from '../api/settings.api';
import { useUiStore } from '../stores/ui.store';
import { useAuthStore } from '../stores/auth.store';
import { useUserSettings } from './use-user-settings';

/** Puts the signed-in user's own look and sidebar in place, as stored on the account. Mount once near the app root. */
export function useUiPreferencesSync() {
  const userId = useAuthStore((s) => s.user?.id);
  const { claim, adoptAppearance, adoptSidebar } = useUiStore.getState();
  const { data } = useUserSettings();
  const loaded = data !== undefined;
  const appearance = data?.appearance;
  const sidebar = data?.sidebar;

  // In this order: whose browser copy this is has to be settled before the rest builds on it. The two settings on
  // their own, so storing one never puts the account's older value of the other back over a click just made.
  useEffect(() => {
    if (loaded && userId !== undefined) claim(userId);
  }, [loaded, userId, claim]);
  useEffect(() => {
    if (loaded) adoptAppearance(appearance);
  }, [loaded, userId, appearance, adoptAppearance]);
  useEffect(() => {
    if (loaded) adoptSidebar(sidebar);
  }, [loaded, userId, sidebar, adoptSidebar]);
}

/** Fetches the admin-set installation-wide accent default and applies it, unless the user has a personal override. Mount once near the app root. */
export function useWebguiThemeSync() {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated());
  const setInstallDefaultAccent = useUiStore((s) => s.setInstallDefaultAccent);
  const { data } = useQuery({
    queryKey: ['webgui-theme'],
    queryFn: settingsApi.getWebguiTheme,
    staleTime: 5 * 60 * 1000,
    enabled: isAuthenticated,
  });

  useEffect(() => {
    if (data?.preset) {
      setInstallDefaultAccent(data.preset);
    }
  }, [data?.preset, setInstallDefaultAccent]);
}

export function useSetWebguiTheme() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (preset: AccentPreset) => settingsApi.setWebguiTheme(preset),
    onSuccess: (data) => qc.setQueryData(['webgui-theme'], data),
  });
}

/** Same pattern as useWebguiThemeSync above, but for the structural base theme (e.g. OLED-Black) rather than the accent color. Mount once near the app root. */
export function useWebguiBaseThemeSync() {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated());
  const setInstallDefaultBaseTheme = useUiStore((s) => s.setInstallDefaultBaseTheme);
  const { data } = useQuery({
    queryKey: ['webgui-base-theme'],
    queryFn: settingsApi.getWebguiBaseTheme,
    staleTime: 5 * 60 * 1000,
    enabled: isAuthenticated,
  });

  useEffect(() => {
    if (data?.theme) {
      setInstallDefaultBaseTheme(data.theme);
    }
  }, [data?.theme, setInstallDefaultBaseTheme]);
}

export function useSetWebguiBaseTheme() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (theme: BaseTheme) => settingsApi.setWebguiBaseTheme(theme),
    onSuccess: (data) => qc.setQueryData(['webgui-base-theme'], data),
  });
}

/** Same pattern again for the layout/typography design (Cockpit or Lounge). Mount once near the app root. */
export function useWebguiDesignSync() {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated());
  const setInstallDefaultDesign = useUiStore((s) => s.setInstallDefaultDesign);
  const { data } = useQuery({
    queryKey: ['webgui-design'],
    queryFn: settingsApi.getWebguiDesign,
    staleTime: 5 * 60 * 1000,
    enabled: isAuthenticated,
  });

  useEffect(() => {
    if (data?.design) {
      setInstallDefaultDesign(data.design);
    }
  }, [data?.design, setInstallDefaultDesign]);
}

export function useSetWebguiDesign() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (design: Design) => settingsApi.setWebguiDesign(design),
    onSuccess: (data) => qc.setQueryData(['webgui-design'], data),
  });
}

/** The design in effect: the user's own choice, else the installation default. */
export function useDesign(): Design {
  return useUiStore((s) => s.designOverride ?? s.installDefaultDesign);
}
