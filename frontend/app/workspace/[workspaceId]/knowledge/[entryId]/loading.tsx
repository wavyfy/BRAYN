import { BodySkeleton, CardSkeleton, FormCardSkeleton, HeaderSkeleton, Skeleton } from '@/components/ui/skeleton';

/** Mirrors a knowledge entry: the entry text beside the edit form. */
export default function Loading() {
  return (
    <main aria-busy="true" aria-label="Loading entry">
      <HeaderSkeleton back />
      <BodySkeleton>
        <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
          <CardSkeleton title={false}>
            <Skeleton className="h-6 w-56" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
          </CardSkeleton>
          <FormCardSkeleton fields={2} />
        </div>
      </BodySkeleton>
    </main>
  );
}
