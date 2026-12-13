import type { HTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

/**
 * The one signature surface on a screen: an ink panel with its own text colours, used to mark the single thing to
 * look at first (the dashboard briefing, a customer's next best action). More than one per screen defeats the point.
 */
export function SignalBand({ className, ...props }: HTMLAttributes<HTMLElement>) {
  return <section className={cn('rounded-2xl bg-ink p-6 text-ink-foreground shadow-raised', className)} {...props} />;
}

/** Small uppercase label for the top of a SignalBand. */
export function SignalEyebrow({ className, ...props }: HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn('text-[11px] font-medium uppercase tracking-[0.08em] text-ink-muted', className)} {...props} />;
}

/** Button-shaped link for use on the ink surface (the regular primary button is ink-on-ink there). */
export const signalActionClass =
  'inline-flex h-9 items-center gap-1.5 rounded-lg bg-ink-foreground px-3.5 text-[13px] font-medium text-ink transition hover:opacity-90 active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink-foreground focus-visible:ring-offset-2 focus-visible:ring-offset-ink max-md:h-11';
