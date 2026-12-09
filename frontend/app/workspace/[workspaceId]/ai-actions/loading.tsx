import { BodySkeleton, CardSkeleton, HeaderSkeleton, Skeleton } from '@/components/ui/skeleton';

/** Mirrors AI Actions: summary line, decision cards with their buttons, then the history table. */
export default function Loading() {
  return (
    <main aria-busy="true" aria-label="Loading AI actions">
      <HeaderSkeleton action />
      <BodySkeleton className="space-y-6">
        <Skeleton className="h-4 w-96 max-w-full" />
        <Skeleton className="h-4 w-44" />
        {[0, 1].map((row) => (
          <div key={row} className="space-y-3 rounded-xl border border-border border-l-[3px] border-l-warning bg-surface px-5 py-4 shadow-panel">
            <Skeleton className="h-6 w-64 max-w-full" />
            <div className="flex gap-2">
              <Skeleton className="h-5 w-20 rounded-full" />
              <Skeleton className="h-5 w-44 rounded-full" />
            </div>
            <div className="flex gap-2">
              <Skeleton className="h-8 w-24 rounded-lg" />
              <Skeleton className="h-8 w-20 rounded-lg" />
            </div>
          </div>
        ))}
        <Skeleton className="h-4 w-36" />
        <CardSkeleton title={false}>
          {[0, 1, 2].map((row) => (
            <Skeleton key={row} className="h-10 w-full" />
          ))}
        </CardSkeleton>
      </BodySkeleton>
    </main>
  );
}
