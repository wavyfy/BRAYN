import { BodySkeleton, CardSkeleton, HeaderSkeleton, SectionSkeleton, Skeleton } from '@/components/ui/skeleton';

/** Mirrors Settings: three grouped sections (General, Appearance, Team) in one column. */
export default function Loading() {
  return (
    <main aria-busy="true" aria-label="Loading settings">
      <HeaderSkeleton />
      <BodySkeleton>
        <div className="max-w-3xl space-y-10">
          <div className="space-y-4">
            <SectionSkeleton icon />
            <CardSkeleton title={false}>
              <div className="flex items-center gap-3">
                <Skeleton className="h-11 w-11 rounded-full" />
                <Skeleton className="h-6 w-48" />
              </div>
              <Skeleton className="h-9 w-full rounded-lg" />
              <Skeleton className="h-10 w-full" />
            </CardSkeleton>
          </div>
          <div className="space-y-4">
            <SectionSkeleton icon />
            <CardSkeleton title={false}>
              <Skeleton className="h-9 w-full max-w-sm rounded-lg" />
            </CardSkeleton>
          </div>
          <div className="space-y-4">
            <SectionSkeleton icon />
            <CardSkeleton>
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </CardSkeleton>
          </div>
        </div>
      </BodySkeleton>
    </main>
  );
}
