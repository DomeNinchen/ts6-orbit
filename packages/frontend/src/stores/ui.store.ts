import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import {
  NAV_SECTIONS, isDarkBaseTheme,
  type AccentPreset, type AppearanceSetting, type BaseTheme, type DarkBaseTheme, type Design, type LightBaseTheme,
  type NavSection, type SidebarSetting,
} from '@ts6/common';
import i18n from '@/lib/i18n';
import { saveLatestUserSetting } from '@/hooks/use-user-settings';

const STORAGE_KEY = 'ts6-ui';
const STORAGE_VERSION = 3;

const DEFAULT_APPEARANCE: AppearanceSetting = {
  design: null, baseTheme: null, accent: null, lastDarkTheme: 'command-deck', lastLightTheme: 'daylight',
};
const DEFAULT_SIDEBAR: SidebarSetting = { collapsed: false, collapsedSections: [] };

function applyAccent(preset: AccentPreset) {
  document.documentElement.dataset.accent = preset;
}

/** The design is a `data-design` attribute; the Lounge styles hang off it (see globals.css). */
function applyDesign(design: Design) {
  document.documentElement.dataset.design = design;
}

/** The base theme is what decides light vs. dark, so the `.dark` class follows from it. */
function applyBaseTheme(theme: BaseTheme) {
  document.documentElement.dataset.baseTheme = theme;
  document.documentElement.classList.toggle('dark', isDarkBaseTheme(theme));
}

/** Everything above at once; without a state (unreadable storage) the look the app ships with. */
function applyLook(state?: UiStore) {
  applyAccent(state?.accentOverride ?? state?.installDefaultAccent ?? 'violet');
  applyBaseTheme(state?.baseThemeOverride ?? state?.installDefaultBaseTheme ?? 'command-deck');
  applyDesign(state?.designOverride ?? state?.installDefaultDesign ?? 'cockpit');
}

/**
 * The look and the sidebar belong to the signed-in account (user settings `appearance` and
 * `sidebar`): every change is stored there right away, and `useUiPreferencesSync` brings back what
 * the account holds. This browser's storage is only the copy that is shown until then, so a reload
 * does not flash the default look and the login page keeps the last one.
 */
interface UiStore {
  sidebarCollapsed: boolean;
  /** The Cockpit sidebar as a drawer on phone width (below md) - per page view, never persisted. */
  mobileNavOpen: boolean;
  /** The global search window (Ctrl/Cmd+K) - never persisted. */
  searchOpen: boolean;
  /** Which sidebar nav sections (e.g. "Management") are collapsed - independent of the whole-sidebar collapse above. */
  collapsedSections: NavSection[];
  /** This user's personal choice, overriding the installation default below. null = follow the installation default. */
  accentOverride: AccentPreset | null;
  /** The admin-set installation-wide default (Settings → WebGui) - fetched fresh on load, never persisted locally. */
  installDefaultAccent: AccentPreset;
  /** Same personal-override-vs-installation-default pattern as the accent above, but for the structural background/surface palette (e.g. OLED-Black) rather than the brand color. */
  baseThemeOverride: BaseTheme | null;
  installDefaultBaseTheme: BaseTheme;
  /** What the header's light/dark button jumps back to, so switching modes keeps each side's chosen theme. */
  lastDarkTheme: DarkBaseTheme;
  lastLightTheme: LightBaseTheme;
  /** Same personal-override-vs-installation-default pattern again, for the layout/typography design. */
  designOverride: Design | null;
  installDefaultDesign: Design;
  /** Whose values these are; null = chosen before they were stored on the account. */
  accountId: number | null;
  toggleSidebar: () => void;
  setMobileNavOpen: (open: boolean) => void;
  setSearchOpen: (open: boolean) => void;
  toggleSection: (section: NavSection) => void;
  /** Swaps between the most recently used light and dark theme. */
  toggleTheme: () => void;
  setAccentOverride: (preset: AccentPreset | null) => void;
  setInstallDefaultAccent: (preset: AccentPreset) => void;
  setBaseThemeOverride: (theme: BaseTheme | null) => void;
  setInstallDefaultBaseTheme: (theme: BaseTheme) => void;
  setDesignOverride: (design: Design | null) => void;
  setInstallDefaultDesign: (design: Design) => void;
  /** Makes this browser's copy the given user's: what another account left here is not their choice, so it goes back to the defaults. */
  claim: (userId: number) => void;
  /** Takes over what the account holds; what it does not hold yet is stored there once from this browser. */
  adoptAppearance: (stored: AppearanceSetting | undefined) => void;
  adoptSidebar: (stored: SidebarSetting | undefined) => void;
}

const appearanceOf = (s: UiStore): AppearanceSetting => ({
  design: s.designOverride,
  baseTheme: s.baseThemeOverride,
  accent: s.accentOverride,
  lastDarkTheme: s.lastDarkTheme,
  lastLightTheme: s.lastLightTheme,
});
const fromAppearance = (a: AppearanceSetting) => ({
  designOverride: a.design,
  baseThemeOverride: a.baseTheme,
  accentOverride: a.accent,
  lastDarkTheme: a.lastDarkTheme,
  lastLightTheme: a.lastLightTheme,
});
const sidebarOf = (s: UiStore): SidebarSetting => ({ collapsed: s.sidebarCollapsed, collapsedSections: s.collapsedSections });
const fromSidebar = (s: SidebarSetting) => ({ sidebarCollapsed: s.collapsed, collapsedSections: s.collapsedSections });

const isSame = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export const useUiStore = create<UiStore>()(
  persist(
    (set, get) => {
      const saveAppearance = () => saveLatestUserSetting('appearance', () => appearanceOf(get()));
      const saveSidebar = () => saveLatestUserSetting('sidebar', () => sidebarOf(get()));
      return {
        sidebarCollapsed: false,
        mobileNavOpen: false,
        searchOpen: false,
        collapsedSections: [],
        accentOverride: null,
        installDefaultAccent: 'violet',
        baseThemeOverride: null,
        installDefaultBaseTheme: 'command-deck',
        lastDarkTheme: 'command-deck',
        lastLightTheme: 'daylight',
        designOverride: null,
        installDefaultDesign: 'cockpit',
        accountId: null,
        toggleSidebar: () => {
          set({ sidebarCollapsed: !get().sidebarCollapsed });
          saveSidebar();
        },
        setMobileNavOpen: (open) => set({ mobileNavOpen: open }),
        setSearchOpen: (open) => set({ searchOpen: open }),
        toggleSection: (section) => {
          const collapsed = get().collapsedSections;
          set({ collapsedSections: collapsed.includes(section) ? collapsed.filter((s) => s !== section) : [...collapsed, section] });
          saveSidebar();
        },
        toggleTheme: () => {
          const current = get().baseThemeOverride ?? get().installDefaultBaseTheme;
          get().setBaseThemeOverride(isDarkBaseTheme(current) ? get().lastLightTheme : get().lastDarkTheme);
        },
        setAccentOverride: (preset) => {
          set({ accentOverride: preset });
          applyAccent(preset ?? get().installDefaultAccent);
          saveAppearance();
        },
        setInstallDefaultAccent: (preset) => {
          set({ installDefaultAccent: preset });
          applyAccent(get().accentOverride ?? preset);
        },
        setBaseThemeOverride: (theme) => {
          const effective = theme ?? get().installDefaultBaseTheme;
          set({
            baseThemeOverride: theme,
            ...(isDarkBaseTheme(effective) ? { lastDarkTheme: effective } : { lastLightTheme: effective }),
          });
          applyBaseTheme(effective);
          saveAppearance();
        },
        setInstallDefaultBaseTheme: (theme) => {
          set({ installDefaultBaseTheme: theme });
          applyBaseTheme(get().baseThemeOverride ?? theme);
        },
        setDesignOverride: (design) => {
          set({ designOverride: design });
          applyDesign(design ?? get().installDefaultDesign);
          saveAppearance();
        },
        setInstallDefaultDesign: (design) => {
          set({ installDefaultDesign: design });
          applyDesign(get().designOverride ?? design);
        },
        claim: (userId) => {
          const { accountId } = get();
          const foreign = accountId !== null && accountId !== userId;
          set({ accountId: userId, ...(foreign && { ...fromAppearance(DEFAULT_APPEARANCE), ...fromSidebar(DEFAULT_SIDEBAR) }) });
          if (foreign) applyLook(get());
        },
        // Untouched defaults are not uploaded: a browser used for the first time would otherwise
        // decide for the account before the one holding the user's real choice gets to.
        adoptAppearance: (stored) => {
          if (stored) {
            set(fromAppearance(stored));
            applyLook(get());
          } else if (!isSame(appearanceOf(get()), DEFAULT_APPEARANCE)) saveAppearance();
        },
        adoptSidebar: (stored) => {
          if (stored) set(fromSidebar(stored));
          else if (!isSame(sidebarOf(get()), DEFAULT_SIDEBAR)) saveSidebar();
        },
      };
    },
    {
      name: STORAGE_KEY,
      version: STORAGE_VERSION,
      migrate: (persisted, fromVersion) => {
        const state = { ...(persisted as Record<string, unknown>) };
        // Before v2 the light/dark choice was its own `theme` field, independent of the base
        // theme. It is now derived from the base theme, so anyone who had picked light keeps
        // a light look by landing on Daylight.
        if (fromVersion < 2 && state.theme === 'light' && !state.baseThemeOverride) state.baseThemeOverride = 'daylight';
        // Before v3 a collapsed section was remembered by its translated name, so a new language or a
        // changed translation opened it again. Names the current language does not have are dropped.
        if (fromVersion < 3) {
          const byName = (state.collapsedSections ?? {}) as Record<string, boolean>;
          state.collapsedSections = NAV_SECTIONS.filter((id) => byName[i18n.t(`nav.sections.${id}`)]);
        }
        return state;
      },
      // installDefaultAccent/installDefaultBaseTheme always come fresh from the server (see
      // useWebguiThemeSync) - persisting a stale copy would let a browser miss an admin's later change to it.
      partialize: (state) => ({
        sidebarCollapsed: state.sidebarCollapsed,
        collapsedSections: state.collapsedSections,
        accentOverride: state.accentOverride,
        baseThemeOverride: state.baseThemeOverride,
        lastDarkTheme: state.lastDarkTheme,
        lastLightTheme: state.lastLightTheme,
        designOverride: state.designOverride,
        accountId: state.accountId,
      }),
      onRehydrateStorage: () => (state) => applyLook(state),
    },
  ),
);

// Another open tab changed something: take it over. Any change here writes the whole state back, so this
// tab would otherwise undo the other one's choice - with nothing more than opening another page. A tab
// still running an older version writes its own format; what that holds is not taken over.
window.addEventListener('storage', (event) => {
  if (event.key !== STORAGE_KEY || !event.newValue) return;
  if (JSON.parse(event.newValue).version === STORAGE_VERSION) void useUiStore.persist.rehydrate();
});
