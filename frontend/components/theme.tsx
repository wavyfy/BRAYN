'use client';

import { createContext, useContext, useId, useState } from 'react';
import { parseTheme, THEME_COOKIE, THEMES, type Theme } from '@/lib/theme';
import { MonitorIcon, MoonIcon, SunIcon } from '@/components/ui/icons';
import { cn } from '@/lib/utils';

const ThemeContext = createContext<{ theme: Theme; setTheme: (theme: Theme) => void }>({ theme: 'system', setTheme: () => {} });

/** `initial` comes from the server's cookie read, so the first client render matches the server markup. */
export function ThemeProvider({ initial, children }: { initial: Theme; children: React.ReactNode }) {
  const [theme, setState] = useState(initial);
  const setTheme = (next: Theme) => {
    setState(next);
    document.documentElement.dataset.theme = next;
    const secure = window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${THEME_COOKIE}=${next}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
  };
  return <ThemeContext.Provider value={{ theme, setTheme }}>{children}</ThemeContext.Provider>;
}

const LABELS: Record<Theme, string> = { light: 'Light', dark: 'Dark', system: 'System' };

const ICONS = { light: SunIcon, dark: MoonIcon, system: MonitorIcon };

/**
 * Light / Dark / System as one segmented control of native radios (arrow keys and grouping for free). `showLabels`
 * spells the options out (Settings); the compact form is icons only, each still named for assistive tech.
 */
export function ThemeToggle({ className, showLabels = false }: { className?: string; showLabels?: boolean }) {
  const { theme, setTheme } = useContext(ThemeContext);
  const name = useId();
  return (
    <div role="radiogroup" aria-label="Theme" className={cn('flex rounded-lg bg-subtle p-0.5 ring-1 ring-inset ring-border', className)}>
      {THEMES.map((option) => {
        const OptionIcon = ICONS[option];
        return (
          <label
            key={option}
            title={LABELS[option]}
            className="relative flex min-h-8 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 text-[13px] text-muted-foreground transition duration-150 hover:text-foreground has-[:checked]:bg-surface has-[:checked]:font-medium has-[:checked]:text-accent has-[:checked]:shadow-panel has-[:checked]:ring-1 has-[:checked]:ring-inset has-[:checked]:ring-accent/30 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-focus max-md:min-h-11"
          >
            <input
              type="radio"
              name={name}
              value={option}
              checked={theme === option}
              onChange={() => setTheme(parseTheme(option))}
              aria-label={LABELS[option]}
              className="absolute inset-0 cursor-pointer opacity-0"
            />
            <OptionIcon className="h-4 w-4" />
            {showLabels && <span>{LABELS[option]}</span>}
          </label>
        );
      })}
    </div>
  );
}
