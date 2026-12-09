import { Fragment, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** One figure in a MetricStrip: small label, large tabular value, optional context. The value and hint wrap rather than truncate: a clipped amount would silently hide digits. */
/** A long figure drops a size and may only wrap after a thousands comma, so its digits are never split mid-group. `<wbr>` adds no text, so the value still reads and copies exactly. */
function breakAfterCommas(value: string): ReactNode {
  return value.split(',').map((part, index, parts) => (
    <Fragment key={index}>
      {part}
      {index < parts.length - 1 && (
        <>
          ,<wbr />
        </>
      )}
    </Fragment>
  ));
}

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
    <div className={cn('min-w-0 px-5 py-4', className)}>
      <dt className="text-[11px] font-medium uppercase leading-4 tracking-[0.06em] text-muted-foreground [overflow-wrap:anywhere]">{label}</dt>
      <dd
        className={cn(
          'mt-1.5 font-semibold tracking-[-0.02em] tabular-nums text-foreground [overflow-wrap:anywhere]',
          long ? 'text-lg leading-6' : 'text-[26px] leading-8',
        )}
      >
        {typeof value === 'string' ? breakAfterCommas(value) : value}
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
        'grid grid-cols-2 overflow-hidden rounded-xl border border-border bg-surface shadow-panel sm:grid-cols-3 lg:auto-cols-fr lg:grid-flow-col lg:grid-cols-none',
        '[&>*]:border-border max-lg:[&>*]:border-b lg:[&>*:not(:first-child)]:border-l',
        className,
      )}
    >
      {children}
    </dl>
  );
}
