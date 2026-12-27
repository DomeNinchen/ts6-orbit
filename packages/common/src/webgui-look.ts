// The looks and sidebar sections the web interface knows. One list for both sides: the frontend
// offers and applies them, the backend checks what it is asked to store against them.

export const ACCENT_PRESETS = ['violet', 'teal', 'red', 'blue', 'yellow', 'green', 'orange', 'pink', 'cyan', 'lime'] as const;
export type AccentPreset = (typeof ACCENT_PRESETS)[number];

/**
 * The structural background/surface palette - independent of (and combinable with) the
 * accent preset above. A base theme also decides whether the app renders light or dark,
 * which is why these two lists are kept separate: the UI store derives the `.dark` class
 * from which list the selected theme is in. The light ones are named once more in the
 * frontend's public/theme-init.js, which runs before any module is loaded.
 */
export const DARK_BASE_THEMES = ['command-deck', 'oled', 'graphite', 'carbon', 'frost', 'deep-forest', 'petrol'] as const;
export const LIGHT_BASE_THEMES = ['daylight', 'paper', 'frost-light', 'chalk'] as const;
export type DarkBaseTheme = (typeof DARK_BASE_THEMES)[number];
export type LightBaseTheme = (typeof LIGHT_BASE_THEMES)[number];
export type BaseTheme = DarkBaseTheme | LightBaseTheme;

export function isDarkBaseTheme(theme: BaseTheme): theme is DarkBaseTheme {
  return (DARK_BASE_THEMES as readonly string[]).includes(theme);
}

/**
 * The layout and typography - a third axis, independent of base theme and accent.
 * Cockpit is the original dense look (sidebar, tiles); Lounge is typographic, with a
 * two-row top navigation and ruled sections instead of cards.
 */
export const DESIGNS = ['cockpit', 'lounge'] as const;
export type Design = (typeof DESIGNS)[number];

/** The sidebar's sections; each id is also the key of its name under `nav.sections` in the translations. */
export const NAV_SECTIONS = ['overview', 'management', 'security', 'content', 'system', 'automation'] as const;
export type NavSection = (typeof NAV_SECTIONS)[number];
