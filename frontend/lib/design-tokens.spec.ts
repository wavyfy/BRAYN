import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** WCAG 2.2 contrast of the real token values in globals.css, in both themes. */
const css = readFileSync('app/globals.css', 'utf8').replace(/\r\n/g, '\n');
const blockAfter = (selector: string) => {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`missing ${selector}`);
  return css.slice(start, css.indexOf('}', start));
};
const declarations = (selector: string) =>
  Object.fromEntries([...blockAfter(selector).matchAll(/(--[\w-]+|color-scheme):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!]));

const themes = { light: declarations('  :root'), dark: declarations("  :root[data-theme='dark']") };

type Rgb = number[];
const rgb = (theme: keyof typeof themes, name: string): Rgb => {
  const value = themes[theme][`--${name}`];
  if (!value) throw new Error(`missing --${name} in ${theme}`);
  return value.split(' ').map(Number);
};
const blend = (top: Rgb, alpha: number, under: Rgb) => top.map((c, i) => c * alpha + under[i]! * (1 - alpha));
const luminance = (color: Rgb) => {
  const [r, g, b] = color.map((c) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: Rgb, b: Rgb) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

const SURFACES = ['surface', 'canvas', 'subtle', 'background', 'surface-elevated'];
const TEXT = ['foreground', 'muted-foreground', 'accent', 'success', 'warning', 'danger', 'info'];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sources(join(dir, entry.name)) : /(?<!\.(test|spec))\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : [],
  );
}
const appSource = ['app', 'components', 'lib'].flatMap(sources).map((file) => ({ file, text: readFileSync(file, 'utf8') }));

describe.each(['light', 'dark'] as const)('%s theme contrast', (theme) => {
  it.each(TEXT)('%s text reaches 4.5:1 on every surface it is used on', (text) => {
    // The sidebar canvas (`background`) carries only neutral text and the accent icon, never status text.
    const on = ['foreground', 'muted-foreground', 'accent'].includes(text) ? SURFACES : ['surface', 'canvas', 'subtle', 'surface-elevated'];
    for (const surface of on) expect(contrast(rgb(theme, text), rgb(theme, surface)), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
  });

  it('foreground, muted and accent text reach 4.5:1 on the accent-soft selected/hover surface', () => {
    for (const text of ['foreground', 'muted-foreground', 'accent']) expect(contrast(rgb(theme, text), rgb(theme, 'accent-soft')), text).toBeGreaterThanOrEqual(4.5);
  });

  it('ink-foreground and ink-muted text reach 4.5:1 on the ink surface', () => {
    for (const text of ['ink-foreground', 'ink-muted']) expect(contrast(rgb(theme, text), rgb(theme, 'ink')), text).toBeGreaterThanOrEqual(4.5);
  });

  it('faded foreground text used in the app still reaches 4.5:1', () => {
    const alphas = [...new Set(appSource.flatMap(({ text }) => [...text.matchAll(/text-foreground\/(\d+)/g)].map((m) => Number(m[1]) / 100)))];
    for (const alpha of alphas)
      for (const surface of ['surface', 'canvas', 'subtle', 'background'])
        expect(contrast(blend(rgb(theme, 'foreground'), alpha, rgb(theme, surface)), rgb(theme, surface)), `foreground/${alpha} on ${surface}`).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['success', 'warning', 'danger', 'info', 'accent'])('%s badge text reaches 4.5:1 on its own tint', (tone) => {
    // Badges sit on cards and on the bare page canvas (e.g. the AI Actions header), so check both backgrounds.
    for (const ground of ['surface', 'canvas']) {
      const fill = blend(rgb(theme, tone), 0.08, rgb(theme, ground));
      expect(contrast(rgb(theme, tone), fill), `${tone} on ${ground}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(['primary', 'accent'])('text on a %s fill reaches 4.5:1, including button hover', (fill) => {
    const label = rgb(theme, `${fill}-foreground`);
    expect(contrast(label, rgb(theme, fill))).toBeGreaterThanOrEqual(4.5);
    // Only the primary button fades on hover (Button: hover:bg-primary/85).
    if (fill === 'primary') expect(contrast(label, blend(rgb(theme, fill), 0.85, rgb(theme, 'surface')))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['control', 'focus'])('the %s edge reaches 3:1 against the surfaces behind controls', (edge) => {
    const on = edge === 'focus' ? SURFACES : ['surface', 'canvas', 'surface-elevated'];
    for (const surface of on) expect(contrast(rgb(theme, edge), rgb(theme, surface)), `${edge} on ${surface}`).toBeGreaterThanOrEqual(3);
  });
});

describe('theme tokens', () => {
  it('light and dark define exactly the same tokens', () => {
    expect(Object.keys(themes.dark).sort()).toEqual(Object.keys(themes.light).sort());
  });

  it('the system theme uses the same values as the explicit dark theme, and never overrides an explicit light choice', () => {
    expect(css).toContain("@media (prefers-color-scheme: dark) {\n    :root:not([data-theme='light']) {");
    expect(declarations("    :root:not([data-theme='light'])")).toEqual(themes.dark);
  });

  it('no component uses a raw colour, a faded focus ring or faded placeholder text', () => {
    const raw = /#[0-9a-fA-F]{6}\b|rgba?\(\d|\b(bg|text|border|ring)-(white|black|(gray|slate|zinc|neutral|stone|red|green|blue|amber|teal)-\d+)\b|ring-focus\/\d|placeholder:text-muted-foreground\/\d/;
    expect(appSource.filter(({ text }) => raw.test(text)).map(({ file }) => file)).toEqual([]);
  });
});
