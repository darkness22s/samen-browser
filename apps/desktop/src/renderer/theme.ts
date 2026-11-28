// Theme choice for the renderer. Dark is the default whatever the OS says. The choice is kept in
// localStorage (per viewer, which is all a desktop window needs); every storage call can fail, so none is trusted.

export type ThemeChoice = 'dark' | 'light' | 'system';

const KEY = 'samen.theme';
const media = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;

export function getTheme(): ThemeChoice {
  try {
    const v = window.localStorage.getItem(KEY);
    if (v === 'light' || v === 'system') return v;
  } catch {
    /* storage unavailable: default */
  }
  return 'dark';
}

/** Sets data-theme on <html> from the choice. CSS defaults to dark when the attribute says nothing. */
export function applyTheme(choice: ThemeChoice = getTheme()): void {
  const resolved = choice === 'system' ? (media?.matches ? 'light' : 'dark') : choice;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.themeChoice = choice;
  try {
    // Keeps the native window controls (drawn by the OS over the header) in step with the page.
    window.samen?.setTitleBarTheme(resolved);
  } catch {
    /* bridge unavailable: the controls keep their current colours */
  }
}

export function setTheme(choice: ThemeChoice): void {
  try {
    window.localStorage.setItem(KEY, choice);
  } catch {
    /* not persisted: still applied for this session */
  }
  applyTheme(choice);
}

media?.addEventListener?.('change', () => {
  if (getTheme() === 'system') applyTheme('system');
});
