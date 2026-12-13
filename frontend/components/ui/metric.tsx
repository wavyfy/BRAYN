import { type ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** One figure in a MetricStrip: small label, large tabular value, optional context. A string value never wraps mid-figure: the cell grows to fit it and scrolls only if wider than the whole row, so no digit is clipped or split. */
export function Metric({
  label,
  value,
  hint,
  className,
  compact = false,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  className?: string;
  /** Secondary figures and words ("19 days ago") sit a size below the lead number so they never wrap into giant text. */
  compact?: boolean;
}) {
  const long = compact || (typeof value === 'string' && value.length > 11);
  return (
    <div className={cn('px-5 py-4', className)}>
      <dt className="text-[11px] font-medium uppercase leading-4 tracking-[0.06em] text-muted-foreground [overflow-wrap:anywhere]">{label}</dt>
      <dd
        className={cn(
          'mt-1.5 font-semibold tracking-[-0.02em] tabular-nums text-foreground',
          typeof value === 'string' ? 'overflow-x-auto whitespace-nowrap' : '[overflow-wrap:anywhere]',
          long ? 'text-lg leading-6' : 'text-[26px] leading-8',
        )}
      >
        {value}
      </dd>
      {hint && <dd className="mt-1 text-xs leading-4 text-muted-foreground">{hint}</dd>}
    </div>
  );
}

/** A single hairline-divided row of metrics — one surface instead of one card per number. */
export function MetricStrip({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <dl
      className={cn(
        'flex flex-wrap gap-px overflow-hidden rounded-xl border border-border bg-border shadow-panel',
        '[&>*]:max-w-full [&>*]:flex-[1_1_150px] [&>*]:bg-surface',
        className,
      )}
    >
      {children}
    </dl>
  );
}
