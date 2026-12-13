import { BodySkeleton, FormCardSkeleton, HeaderSkeleton, RowCardSkeleton, Skeleton } from '@/components/ui/skeleton';

/** Mirrors Automations: the rule list beside the new-automation form. */
export default function Loading() {
  return (
    <main aria-busy="true" aria-label="Loading automations">
      <HeaderSkeleton />
      <BodySkeleton>
        <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_380px]">
          <div className="space-y-3">
            <Skeleton className="h-4 w-44" />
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
