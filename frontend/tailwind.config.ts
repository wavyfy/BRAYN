import type { Config } from 'tailwindcss';

function token(name: string) {
  return `rgb(var(--${name}) / <alpha-value>)`;
}

const config: Config = {
  content: ['./app/**/*.{ts,tsx}', './lib/**/*.{ts,tsx}', './components/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        background: token('background'),
        surface: token('surface'),
        canvas: token('canvas'),
        'surface-elevated': token('surface-elevated'),
        subtle: token('subtle'),
        foreground: token('foreground'),
        'muted-foreground': token('muted-foreground'),
        border: token('border'),
        'border-strong': token('border-strong'),
        control: token('control'),
        primary: token('primary'),
        'primary-foreground': token('primary-foreground'),
        accent: token('accent'),
        'accent-foreground': token('accent-foreground'),
        'accent-soft': token('accent-soft'),
        success: token('success'),
        warning: token('warning'),
        danger: token('danger'),
        info: token('info'),
        focus: token('focus'),
        scrim: token('scrim'),
        ink: token('ink'),
        'ink-foreground': token('ink-foreground'),
        'ink-muted': token('ink-muted'),
      },
      /* Two elevation levels: panels sit just above the canvas; the canvas and popovers float. Per theme, in globals.css. */
      /* Vercel scale: 6px controls, 12px panels. */
      borderRadius: { md: '6px', lg: '6px', xl: '12px', '2xl': '12px' },
      boxShadow: {
        panel: 'var(--shadow-panel)',
        raised: 'var(--shadow-raised)',
      },
      fontFamily: {
        sans: ['var(--font-inter)', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        display: ['var(--font-inter)', 'ui-sans-serif', 'system-ui', 'sans-serif'],
      },
    },
  },
  plugins: [],
};

export default config;
