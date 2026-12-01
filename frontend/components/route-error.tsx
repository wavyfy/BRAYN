'use client';

import { startTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { LinkButton } from '@/components/ui/link-button';

/**
 * Backstop for an unexpected failure on a route. Pages already handle
 * expected API errors (401/403/404/409/422) inline, so only a genuine
 * bug or network failure reaches an error boundary. `error.message` is
 * never shown: it is raw technical text.
 */
export function RouteError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const router = useRouter();
  // reset() alone re-renders the same failed server result, so the server data is re-fetched with it.
  const retry = () =>
    startTransition(() => {
      router.refresh();
      reset();
    });

  return (
    <main className="flex min-h-[60vh] items-center justify-center px-6 py-16">
      <div role="alert" className="flex max-w-sm flex-col items-center gap-2 text-center">
        <h1 className="text-base font-semibold text-foreground">Something went wrong</h1>
        <p className="text-[13px] text-muted-foreground">
          BRAYN could not load this page. Check your connection and try again. If it keeps happening, wait a few minutes.
        </p>
        <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
          <Button size="sm" onClick={retry}>
            Try again
          </Button>
          <LinkButton href="/" variant="secondary" size="sm">
            &larr; Back to Workspaces
          </LinkButton>
        </div>
      </div>
    </main>
  );
}
