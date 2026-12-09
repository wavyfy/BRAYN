import { BodySkeleton, CardSkeleton, HeaderSkeleton, Skeleton } from '@/components/ui/skeleton';

/** Mirrors the customer list: header, search row, then avatar rows. */
export default function Loading() {
  return (
    <main aria-busy="true" aria-label="Loading customers">
      <HeaderSkeleton />
      <BodySkeleton>
        <CardSkeleton title={false} className="overflow-hidden">
          <div className="flex gap-2">
            <Skeleton className="h-9 flex-1 rounded-lg" />
            <Skeleton className="h-9 w-20 rounded-lg" />
          </div>
          <Skeleton className="h-3 w-40" />
          {[0, 1, 2, 3, 4, 5].map((row) => (
            <div key={row} className="flex items-center gap-3 border-t border-border pt-3">
              <Skeleton className="h-8 w-8 rounded-full" />
              <div className="flex-1 space-y-1.5">
                <Skeleton className="h-4 w-44" />
                <Skeleton className="h-3 w-56 max-w-full" />
              </div>
              <Skeleton className="hidden h-4 w-20 sm:block" />
            </div>
          ))}
        </CardSkeleton>
      </BodySkeleton>
    </main>
  );
}
