import type { ReactNode } from 'react';
import { BodySkeleton, CardSkeleton, HeaderSkeleton, Skeleton } from '@/components/ui/skeleton';

function GroupSkeleton({ className = '', children }: { className?: string; children: ReactNode }) {
  return (
    <div className={`grid grid-cols-1 gap-4 lg:grid-cols-[220px_minmax(0,1fr)] lg:gap-8 ${className}`}>
      <div className="space-y-2">
        <Skeleton className="mb-3 h-8 w-8 rounded-lg" />
        <Skeleton className="h-4 w-28" />
        <Skeleton className="h-3.5 w-full" />
      </div>
      <div className="min-w-0 space-y-4">{children}</div>
    </div>
  );
}

/** Mirrors Settings: General, Appearance and Team as rows, each with its name on the left and its card on the right. */
export default function Loading() {
  return (
    <main aria-busy="true" aria-label="Loading settings">
      <HeaderSkeleton />
      <BodySkeleton className="space-y-8">
        <GroupSkeleton>
          <CardSkeleton title={false}>
            <div className="flex items-center gap-3">
              <Skeleton className="h-11 w-11 rounded-full" />
              <Skeleton className="h-6 w-48" />
            </div>
            <Skeleton className="h-9 w-full rounded-lg" />
            <Skeleton className="h-10 w-full" />
          </CardSkeleton>
        </GroupSkeleton>
        <GroupSkeleton className="border-t border-border pt-8">
          <CardSkeleton title={false}>
            <Skeleton className="h-9 w-full max-w-sm rounded-lg" />
          </CardSkeleton>
        </GroupSkeleton>
        <GroupSkeleton className="border-t border-border pt-8">
          <CardSkeleton>
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </CardSkeleton>
        </GroupSkeleton>
      </BodySkeleton>
    </main>
  );
}
