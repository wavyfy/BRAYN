import { BodySkeleton, CardSkeleton, HeaderSkeleton, Skeleton } from '@/components/ui/skeleton';

/** Mirrors an automation's detail: back link, header, rule summary, run history. */
export default function Loading() {
  return (
    <main aria-busy="true" aria-label="Loading automation">
      <HeaderSkeleton back action />
      <BodySkeleton className="space-y-8">
        <CardSkeleton>
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-4 w-1/2" />
        </CardSkeleton>
        <CardSkeleton>
          {[0, 1, 2].map((row) => (
            <Skeleton key={row} className="h-10 w-full" />
          ))}
        </CardSkeleton>
      </BodySkeleton>
    </main>
  );
}
