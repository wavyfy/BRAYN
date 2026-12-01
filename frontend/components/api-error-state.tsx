import { LinkButton } from '@/components/ui/link-button';
import { RetryButton } from '@/components/retry-button';

const TITLE_BY_STATUS: Partial<Record<number, string>> = {
  401: 'Session expired',
  403: 'Access denied',
  404: 'Not found',
  409: 'Conflict',
  422: 'Invalid request',
  429: 'Too many requests',
};

/** Failures that can clear on their own: worth a retry, and explained here rather than by the server's text. */
function retryMessage(status: number): string | null {
  if (status === 429) return 'BRAYN is receiving too many requests. Wait a moment, then try again.';
  if (status === 408 || status >= 500) return 'BRAYN could not load this page. Try again in a moment.';
  return null;
}

/**
 * Renders an expected API failure (doc 24 — "Errors must provide
 * actionable information"; doc 18 — safe error exposure) as page content
 * rather than a thrown error. For 4xx, `message` is the backend's own
 * vetted, user-facing text (see ApiError in lib/api.ts). Temporary
 * failures get fixed text and a retry.
 */
export function ApiErrorState({
  status,
  message,
  backHref,
  backLabel = 'Back to Workspaces',
}: {
  status: number;
  message: string;
  backHref?: string;
  backLabel?: string;
}) {
  const temporary = retryMessage(status);
  return (
    <main className="flex min-h-[60vh] items-center justify-center px-6 py-16">
      <div className="flex max-w-sm flex-col items-center gap-2 text-center">
        <span className="rounded-md bg-subtle px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground ring-1 ring-inset ring-border">{status}</span>
        <h1 className="mt-1 text-base font-semibold text-foreground">{TITLE_BY_STATUS[status] ?? 'Something went wrong'}</h1>
        <p className="text-[13px] text-muted-foreground">{temporary ?? message}</p>
        {(temporary || backHref) && (
          <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
            {temporary && <RetryButton />}
            {backHref && (
              <LinkButton href={backHref} variant="secondary" size="sm">
                &larr; {backLabel}
              </LinkButton>
            )}
          </div>
        )}
      </div>
    </main>
  );
}
