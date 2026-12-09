import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from '@/lib/utils';

export function Skeleton({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('animate-pulse rounded-md bg-foreground/[0.07]', className)} {...props} />;
}

/** Same geometry as PageHeader / PageBody, so nothing shifts when the real page replaces the skeleton. */
export function HeaderSkeleton({ action = false, back = false }: { action?: boolean; back?: boolean }) {
  return (
    <header className="px-6 pb-6 pt-8 lg:px-8">
      <div className="mx-auto max-w-[1200px]">
        {back && <Skeleton className="mb-2 h-3.5 w-28" />}
        <div className="flex min-h-9 flex-wrap items-end justify-between gap-x-4 gap-y-3">
          <div className="min-w-0">
            <Skeleton className="h-8 w-52" />
            <Skeleton className="mt-2.5 h-3.5 w-80 max-w-full" />
          </div>
          {action && <Skeleton className="h-9 w-28 rounded-lg" />}
        </div>
      </div>
    </header>
  );
}

export function BodySkeleton({ className = '', children }: { className?: string; children: ReactNode }) {
  return (
    <div className="px-6 pb-10 pt-2 lg:px-8">
      <div className={`mx-auto max-w-[1200px] ${className}`}>{children}</div>
    </div>
  );
}

/** A raised card shell with optional title bar, used by every page skeleton. */
export function CardSkeleton({ title = true, className = '', children }: { title?: boolean; className?: string; children?: ReactNode }) {
  return (
    <div className={`rounded-xl border border-border bg-surface shadow-panel ${className}`}>
      {title && (
        <div className="border-b border-border px-5 py-3.5">
          <Skeleton className="h-4 w-36" />
        </div>
      )}
      <div className="space-y-3 p-5">{children}</div>
    </div>
  );
}

/** Section title row (optional icon chip, title, description). */
export function SectionSkeleton({ icon = false }: { icon?: boolean }) {
  return (
    <div className="flex items-start gap-3">
      {icon && <Skeleton className="h-8 w-8 shrink-0 rounded-lg" />}
      <div>
        <Skeleton className="h-4 w-32" />
        <Skeleton className="mt-2 h-3.5 w-64 max-w-full" />
      </div>
    </div>
  );
}

/** A list row card (automation / knowledge entry): title, meta line. */
export function RowCardSkeleton() {
  return (
    <div className="rounded-xl border border-border bg-surface px-5 py-4 shadow-panel">
      <div className="flex items-center justify-between gap-4">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-5 w-16 rounded-full" />
      </div>
      <Skeleton className="mt-3 h-3.5 w-2/3" />
    </div>
  );
}

/** The new-entry / new-automation side form. */
export function FormCardSkeleton({ fields = 3 }: { fields?: number }) {
  return (
    <CardSkeleton title={false}>
      <Skeleton className="h-4 w-32" />
      <Skeleton className="h-3.5 w-56 max-w-full" />
      {Array.from({ length: fields }, (_, index) => (
        <div key={index} className="space-y-1.5 pt-1">
          <Skeleton className="h-3.5 w-16" />
          <Skeleton className="h-9 w-full rounded-lg" />
        </div>
      ))}
      <Skeleton className="h-9 w-32 rounded-lg" />
    </CardSkeleton>
  );
}

/** A row of N hairline-divided metric cells (dashboard KPIs, customer facts). */
export function MetricsSkeleton({ count = 4, className = '' }: { count?: number; className?: string }) {
  return (
    <div
      className={`grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border shadow-panel ${count === 5 ? 'sm:grid-cols-3 lg:grid-cols-5' : 'lg:grid-cols-4'} ${className}`}
    >
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="space-y-2 bg-surface px-5 py-4">
          <Skeleton className="h-3 w-20" />
          <Skeleton className="h-7 w-16" />
          <Skeleton className="h-3 w-24" />
        </div>
      ))}
    </div>
  );
}

/** Generic route-level loading state, for routes without a dedicated skeleton. */
export function PageSkeleton() {
  return (
    <main aria-busy="true" aria-label="Loading">
      <HeaderSkeleton />
      <BodySkeleton className="space-y-6">
        <CardSkeleton>
          {[0, 1, 2, 3].map((row) => (
            <Skeleton key={row} className="h-10 w-full" />
          ))}
        </CardSkeleton>
      </BodySkeleton>
    </main>
  );
}
