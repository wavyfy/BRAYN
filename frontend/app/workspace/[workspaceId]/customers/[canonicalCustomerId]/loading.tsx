import { CardSkeleton, MetricsSkeleton, SectionSkeleton, Skeleton } from '@/components/ui/skeleton';

/** Mirrors the customer page: profile card with its five facts, then opportunities / activity / Ask beside the context rail. */
export default function Loading() {
  return (
    <main aria-busy="true" aria-label="Loading customer">
      <div className="px-6 pb-6 pt-8 lg:px-8">
        <div className="mx-auto max-w-[1280px] overflow-hidden rounded-2xl border border-border bg-surface shadow-raised">
          <div className="flex items-center gap-4 border-b border-border bg-accent-soft/50 px-5 py-5 sm:px-6">
            <Skeleton className="h-11 w-11 rounded-full" />
            <div className="space-y-2">
              <Skeleton className="h-7 w-56" />
              <Skeleton className="h-3.5 w-64 max-w-full" />
            </div>
          </div>
          <MetricsSkeleton count={5} className="rounded-none border-0 shadow-none" />
        </div>
      </div>
      <div className="mx-auto grid max-w-[1280px] grid-cols-1 items-start gap-6 px-6 pb-10 lg:grid-cols-[minmax(0,1fr)_360px] lg:gap-8 lg:px-8">
        <div className="min-w-0 space-y-8">
          <div className="space-y-3 rounded-2xl bg-ink p-6 shadow-raised">
            <Skeleton className="h-3 w-28 bg-ink-foreground/15" />
            <Skeleton className="h-7 w-64 max-w-full bg-ink-foreground/15" />
            <Skeleton className="h-4 w-80 max-w-full bg-ink-foreground/15" />
            <Skeleton className="h-9 w-36 rounded-lg bg-ink-foreground/15" />
          </div>
          <div className="space-y-3">
            <SectionSkeleton />
            <CardSkeleton title={false}>
              <Skeleton className="h-5 w-48" />
              <Skeleton className="h-3.5 w-full" />
              <Skeleton className="h-9 w-full rounded-lg" />
            </CardSkeleton>
          </div>
          <div className="space-y-3">
            <SectionSkeleton />
            <CardSkeleton title={false}>
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </CardSkeleton>
          </div>
        </div>
        <div className="space-y-6">
          {[0, 1, 2].map((block) => (
            <div key={block} className="space-y-3">
              <Skeleton className="h-4 w-32" />
              <CardSkeleton title={false}>
                <Skeleton className="h-3.5 w-full" />
                <Skeleton className="h-3.5 w-3/4" />
              </CardSkeleton>
            </div>
          ))}
        </div>
      </div>
    </main>
  );
}
