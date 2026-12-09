'use client';

import { createContext, useContext, useId, useState } from 'react';
import { parseTheme, THEME_COOKIE, THEMES, type Theme } from '@/lib/theme';
import { Select } from '@/components/ui/select';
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

export function ThemeToggle({ className }: { className?: string }) {
  const { theme, setTheme } = useContext(ThemeContext);
  const id = useId();
  return (
    <div className={cn('flex items-center gap-2', className)}>
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        Theme
      </label>
      <Select id={id} value={theme} onChange={(event) => setTheme(parseTheme(event.target.value))} className="min-w-0 flex-1 text-[13px]">
        {THEMES.map((option) => (
          <option key={option} value={option}>
            {LABELS[option]}
          </option>
        ))}
      </Select>
    </div>
  );
}
