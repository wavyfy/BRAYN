import { BodySkeleton, HeaderSkeleton, SectionSkeleton, Skeleton } from '@/components/ui/skeleton';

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

/** Mirrors Integrations: two grouped sections of provider cards (header band + controls). */
export default function Loading() {
  return (
    <main aria-busy="true" aria-label="Loading integrations">
      <HeaderSkeleton />
      <BodySkeleton className="space-y-4">
        <SectionSkeleton icon />
        <ProviderSkeleton />
        <ProviderSkeleton />
        <div className="pt-6">
          <SectionSkeleton icon />
        </div>
        <ProviderSkeleton />
        <ProviderSkeleton />
      </BodySkeleton>
    </main>
  );
}
