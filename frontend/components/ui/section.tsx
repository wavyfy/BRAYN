import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Card } from './card';

/** A titled region on the page canvas: quiet 14px title, optional count/description, one action on the right. */
export function SectionHeader({
  title,
  count,
  description,
  action,
  icon,
  className,
  as: Heading = 'h2',
}: {
  title: string;
  count?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  /** Optional glyph in a tinted chip, to anchor a major section (e.g. on Settings). */
  icon?: ReactNode;
  className?: string;
  as?: 'h2' | 'h3';
}) {
  return (
    <div className={cn('flex flex-wrap items-center justify-between gap-x-3 gap-y-2', className)}>
      <div className={cn('flex min-w-0 items-start gap-3')}>
        {icon && (
          <span aria-hidden className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent ring-1 ring-inset ring-accent/20">
            {icon}
          </span>
        )}
        <div className="min-w-0">
        <div className="flex items-baseline gap-2">
          <Heading className="text-sm font-semibold text-foreground">{title}</Heading>
          {count !== undefined &&
            (typeof count === 'number' ? (
              // A bare number is a tally, not a status: a quiet pill, never a semantic colour.
              <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-subtle px-1.5 text-xs font-medium tabular-nums leading-5 text-muted-foreground ring-1 ring-inset ring-border">
                {count}
              </span>
            ) : (
              <span className="text-[13px] tabular-nums text-muted-foreground">{count}</span>
            ))}
        </div>
        {description && <p className="mt-0.5 text-[13px] text-muted-foreground">{description}</p>}
        </div>
      </div>
      {action && <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div>}
    </div>
  );
}

/** A heading that sits above its card, so where one section ends and the next begins is never in doubt. */
export function Block({
  title,
  count,
  description,
  action,
  className,
  bodyClassName = 'p-5',
  children,
  'aria-label': ariaLabel,
}: {
  title: string;
  count?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
  bodyClassName?: string;
  children: ReactNode;
  'aria-label'?: string;
}) {
  return (
    <section aria-label={ariaLabel} className={cn('space-y-3', className)}>
      <SectionHeader title={title} count={count} description={description} action={action} className="border-l-4 border-accent pl-3" />
      <Card className={bodyClassName}>{children}</Card>
    </section>
  );
}

/**
 * A titled group laid out as a row: the group's name and description on the left, its options on the right, so the
 * name lines up with the first option. Stacks (name above options) below `lg`.
 */
export function SectionGroup({
  id,
  icon,
  title,
  description,
  className,
  children,
}: {
  id?: string;
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={id ? `${id}-heading` : undefined} className={cn('grid grid-cols-1 gap-4 lg:grid-cols-[220px_minmax(0,1fr)] lg:gap-8', className)}>
      <div className="min-w-0 lg:sticky lg:top-4 lg:self-start">
        {icon && (
          <span aria-hidden className="mb-3 flex h-8 w-8 items-center justify-center rounded-lg bg-accent-soft text-accent ring-1 ring-inset ring-accent/20">
            {icon}
          </span>
        )}
        <h2 id={id ? `${id}-heading` : undefined} className="text-sm font-semibold text-foreground">
          {title}
        </h2>
        {description && <p className="mt-1 text-[13px] leading-5 text-muted-foreground">{description}</p>}
      </div>
      <div className="min-w-0 space-y-4">{children}</div>
    </section>
  );
}
