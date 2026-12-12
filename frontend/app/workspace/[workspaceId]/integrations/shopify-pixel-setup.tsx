'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { activateShopifyPixel, deactivateShopifyPixel, type ShopifyPixelState } from '@/app/actions';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/dialog';
import { ErrorText } from '@/components/ui/alert';
import { StatusBadge } from '@/components/ui/status-badge';

const FAILURE_COPY: Record<NonNullable<ShopifyPixelState['failureReason']>, string> = {
  missing_scope: 'Shopify has not granted BRAYN permission to manage pixels. Reconnect Shopify to approve the new permissions, then try again.',
  not_deployed: 'The BRAYN tracking extension is not available on this store yet. Your existing tracking is unchanged.',
  shopify_error: 'Shopify rejected the request. Your existing tracking is unchanged — try again in a moment.',
};

/**
 * Guided activation of BRAYN's Shopify app pixel. It states only what BRAYN knows: whether the pixel is installed on the
 * store. Visitor consent is enforced by Shopify (the pixel declares it needs analytics consent), so the card says that
 * and links to where the merchant controls it — it never claims a consent state of its own.
 */
export function ShopifyPixelSetup({ workspaceId, state }: { workspaceId: string; state: ShopifyPixelState }) {
  const [pending, setPending] = useState<'activate' | 'deactivate' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  const { confirm, dialog } = useConfirm();

  const active = state.status === 'active' && state.mode === 'pixel';
  // With provisioning switched off, a pixel that is still on keeps its "turn off" control.
  if (!state.shopConnected || (!state.enabled && !active)) return null;

  const run = async (kind: 'activate' | 'deactivate') => {
    setPending(kind);
    setError(null);
    try {
      const result = await (kind === 'activate' ? activateShopifyPixel : deactivateShopifyPixel)(workspaceId);
      if (result && 'busy' in result) {
        setError('A previous change to the pixel is still finishing. Wait a minute, then try again.');
        return;
      }
      router.refresh();
    } catch {
      setError(kind === 'activate' ? 'Could not turn on the BRAYN pixel.' : 'Could not turn off the BRAYN pixel.');
    } finally {
      setPending(null);
    }
  };

  const hasSnippet = state.legacySnippet.writeKeyConfigured;

  return (
    <section aria-label="Shopify tracking pixel" className="mt-4 space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-[13px] font-semibold text-foreground">Store tracking (BRAYN pixel)</h3>
        {active ? (
          <StatusBadge tone="success" dot>Installed on your store</StatusBadge>
        ) : state.status === 'failed' ? (
          <StatusBadge tone="danger" dot>Setup failed</StatusBadge>
        ) : (
          <StatusBadge tone="neutral">Not installed</StatusBadge>
        )}
      </div>

      <p className="text-[13px] leading-5 text-muted-foreground">
        {active
          ? 'BRAYN tracks storefront activity through its Shopify pixel — nothing to paste into your theme.'
          : 'Track storefront activity through Shopify itself — no script to paste into your theme.'}{' '}
        Shopify only runs the pixel for visitors whose privacy choices allow analytics.
      </p>

      {state.status === 'failed' && state.failureReason && (
        <p role="alert" className="rounded-lg bg-danger/[0.07] px-3 py-2 text-[13px] text-danger ring-1 ring-inset ring-danger/20">
          {FAILURE_COPY[state.failureReason]}
        </p>
      )}

      {hasSnippet && !active && (
        <p className="text-[13px] leading-5 text-muted-foreground">
          A tracking script is already on your store. It keeps working until you turn the pixel on; then the script is paused (no double counting) and you can remove it from your theme.
        </p>
      )}
      {hasSnippet && active && (
        <p className="text-[13px] leading-5 text-muted-foreground">The old tracking script is paused. You can remove it from your theme.</p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        {active ? (
          <Button
            variant="secondary"
            loading={pending === 'deactivate'}
            onClick={async () => {
              if (await confirm({ title: 'Turn off the BRAYN pixel?', message: 'BRAYN stops receiving storefront activity from this store until you turn it on again.', confirmLabel: 'Turn off', tone: 'danger' })) {
                await run('deactivate');
              }
            }}
          >
            Turn off pixel
          </Button>
        ) : (
          <Button loading={pending === 'activate'} onClick={() => run('activate')}>
            {state.status === 'failed' ? 'Try again' : hasSnippet ? 'Switch to the BRAYN pixel' : 'Turn on the BRAYN pixel'}
          </Button>
        )}
        {state.privacySettingsUrl && (
          <a className="inline-flex min-h-11 items-center text-[13px] font-medium text-accent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-1 focus-visible:ring-offset-surface rounded-sm" href={state.privacySettingsUrl} target="_blank" rel="noopener noreferrer">
            Review customer privacy settings in Shopify
          </a>
        )}
        {active && state.customerEventsUrl && (
          <a className="inline-flex min-h-11 items-center text-[13px] font-medium text-accent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-1 focus-visible:ring-offset-surface rounded-sm" href={state.customerEventsUrl} target="_blank" rel="noopener noreferrer">
            See the pixel in Shopify
          </a>
        )}
      </div>
      {error && <ErrorText>{error}</ErrorText>}
      {dialog}
    </section>
  );
}
