/** The merchant's colour theme choice. `system` follows the operating system through CSS alone (see globals.css). */
export const THEMES = ['light', 'dark', 'system'] as const;
export type Theme = (typeof THEMES)[number];

/** A cookie, not localStorage: the server must know the choice to render it on the first response, with no flash. */
export const THEME_COOKIE = 'brayn-theme';

/** Anything but a known theme (no cookie, an old or edited value) means `system`. */
export function parseTheme(value: string | undefined): Theme {
  return THEMES.find((theme) => theme === value) ?? 'system';
}
