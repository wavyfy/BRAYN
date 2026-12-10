import { BodySkeleton, FormCardSkeleton, HeaderSkeleton, RowCardSkeleton, Skeleton } from '@/components/ui/skeleton';

/** Mirrors Knowledge: filter pills and entry cards beside the new-entry form. */
export default function Loading() {
  return (
    <main aria-busy="true" aria-label="Loading knowledge">
      <HeaderSkeleton />
      <BodySkeleton>
        <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_400px]">
          <div className="space-y-3">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-10 w-60 rounded-lg" />
            {[0, 1, 2].map((row) => (
              <RowCardSkeleton key={row} />
            ))}
          </div>
          <FormCardSkeleton fields={3} />
        </div>
      </BodySkeleton>
    </main>
  );
}
