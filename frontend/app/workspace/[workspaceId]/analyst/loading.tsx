import { BodySkeleton, CardSkeleton, HeaderSkeleton, Skeleton } from '@/components/ui/skeleton';

/** Mirrors Ask BRAYN: the question form in one centred column. */
export default function Loading() {
  return (
    <main aria-busy="true" aria-label="Loading Ask BRAYN">
      <HeaderSkeleton />
      <BodySkeleton>
        <div className="mx-auto max-w-3xl">
          <CardSkeleton title={false}>
            <Skeleton className="h-24 w-full rounded-lg" />
            <Skeleton className="h-9 w-28 rounded-lg" />
          </CardSkeleton>
        </div>
      </BodySkeleton>
    </main>
  );
}
