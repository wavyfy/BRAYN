import { BodySkeleton, CardSkeleton, HeaderSkeleton, MetricsSkeleton, Skeleton } from '@/components/ui/skeleton';

/** Mirrors the dashboard: header, ink briefing band, KPI strip, attention + sources, pending actions. */
export default function Loading() {
  return (
    <main aria-busy="true" aria-label="Loading dashboard">
      <HeaderSkeleton action />
      <BodySkeleton className="space-y-5">
        <div className="grid gap-8 rounded-2xl bg-ink p-6 shadow-raised md:grid-cols-[minmax(0,1fr)_auto] md:items-end">
          <div className="space-y-3">
            <Skeleton className="h-3 w-16 bg-ink-foreground/15" />
            <Skeleton className="h-9 w-72 max-w-full bg-ink-foreground/15" />
            <Skeleton className="h-4 w-56 max-w-full bg-ink-foreground/15" />
            <Skeleton className="mt-2 h-9 w-40 rounded-lg bg-ink-foreground/15" />
          </div>
          <div className="space-y-3 md:text-right">
            <Skeleton className="h-3 w-32 bg-ink-foreground/15 md:ml-auto" />
            <Skeleton className="h-12 w-16 bg-ink-foreground/15 md:ml-auto" />
            <Skeleton className="h-6 w-56 rounded-full bg-ink-foreground/15" />
          </div>
        </div>
        <MetricsSkeleton />
        <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
          <CardSkeleton>
            {[0, 1].map((row) => (
              <Skeleton key={row} className="h-9 w-full" />
            ))}
          </CardSkeleton>
          <CardSkeleton>
            {[0, 1].map((row) => (
              <Skeleton key={row} className="h-10 w-full" />
            ))}
          </CardSkeleton>
        </div>
        <CardSkeleton>
          <Skeleton className="h-14 w-full" />
        </CardSkeleton>
      </BodySkeleton>
    </main>
  );
}
