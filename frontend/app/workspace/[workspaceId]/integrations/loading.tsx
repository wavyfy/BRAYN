import { BodySkeleton, HeaderSkeleton, Skeleton } from '@/components/ui/skeleton';

function ProviderSkeleton() {
  return (
    <div className="overflow-hidden rounded-xl border border-l-[3px] border-border bg-surface shadow-panel">
      <div className="flex items-center gap-4 border-b border-border bg-accent-soft/40 px-5 py-4">
        <Skeleton className="h-11 w-11 shrink-0 rounded-xl" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-4 w-28" />
          <Skeleton className="h-3.5 w-72 max-w-full" />
        </div>
        <Skeleton className="h-5 w-24 rounded-full" />
      </div>
      <div className="space-y-3 px-5 py-5">
        <Skeleton className="h-3.5 w-3/4" />
        <Skeleton className="h-9 w-40 rounded-lg" />
      </div>
    </div>
  );
}

function GroupSkeleton({ className = '', cards }: { className?: string; cards: number }) {
  return (
    <div className={`grid grid-cols-1 gap-4 lg:grid-cols-[220px_minmax(0,1fr)] lg:gap-8 ${className}`}>
      <div className="space-y-2">
        <Skeleton className="mb-3 h-8 w-8 rounded-lg" />
        <Skeleton className="h-4 w-36" />
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-3/4" />
      </div>
      <div className="min-w-0 space-y-4">
        {Array.from({ length: cards }, (_, index) => (
          <ProviderSkeleton key={index} />
        ))}
      </div>
    </div>
  );
}

/** Mirrors Integrations: group names on the left, their provider cards (header band + controls) on the right. */
export default function Loading() {
  return (
    <main aria-busy="true" aria-label="Loading integrations">
      <HeaderSkeleton />
      <BodySkeleton className="space-y-8">
        <GroupSkeleton cards={2} />
        <GroupSkeleton cards={2} className="border-t border-border pt-8" />
      </BodySkeleton>
    </main>
  );
}
