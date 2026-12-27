// Applies the persisted theme before React renders, to prevent a flash of
// the wrong theme. Kept as an external file (not an inline <script>) so it
// works under a strict script-src 'self' Content-Security-Policy.
// The user's own choices only: the installation defaults arrive from the server after login.
var root = document.documentElement;
root.classList.add('dark');
try {
  var ui = JSON.parse(localStorage.getItem('ts6-ui') || '{}').state || {};
  if (ui.designOverride) root.dataset.design = ui.designOverride;
  // The self-service portal has one fixed, dark look; what an admin picked for the manager is not for it.
  if (!/^\/portal(\/|$)/.test(location.pathname)) {
    // The light base themes, as listed in @ts6/common (LIGHT_BASE_THEMES); every other one is dark.
    if (['daylight', 'paper', 'frost-light', 'chalk'].indexOf(ui.baseThemeOverride) >= 0) root.classList.remove('dark');
    if (ui.baseThemeOverride) root.dataset.baseTheme = ui.baseThemeOverride;
    if (ui.accentOverride) root.dataset.accent = ui.accentOverride;
  }
} catch (e) { /* unreadable storage: the default look */ }
