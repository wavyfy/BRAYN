import type { ReactNode } from 'react';
import { apiFetch, ApiError } from '@/lib/api';
import { Card } from '@/components/ui/card';
import { ApiErrorState } from '@/components/api-error-state';
import { PageBody, PageHeader } from '@/components/ui/page-header';
import { StatusBadge, type BadgeTone } from '@/components/ui/status-badge';
import { CursorIcon, IntegrationsIcon, OrderIcon } from '@/components/ui/icons';
import { SectionGroup } from '@/components/ui/section';
import { ConnectForm } from './connect-form';
import { ShopifyConnect } from './shopify-connect';
import { IntegrationActions, type ImportRun } from './integration-actions';
import { WooCommerceWebhookSetup, type WooCommerceWebhookSettings } from './woocommerce-webhook-setup';
import { FlexyPeConnect, FlexyPeSetup, type FlexyPeWebhookSettings } from './flexype-setup';
import { flexypeUiEnabled } from '@/lib/flexype-ui';
import { ShopifyPixelSetup } from './shopify-pixel-setup';
import type { ShopifyPixelState } from '@/app/actions';
import { WebsiteTrackingConnect, WebsiteTrackingSetup, type WebsiteTrackingSettings } from './website-tracking-setup';

type Integration = {
  id: string;
  provider: string;
  status: 'connected' | 'disconnected' | 'syncing' | 'error';
  lastSyncedAt: string | null;
  lastSyncError: string | null;
};
type WorkspaceSummary = { id: string; role: string };

// The card's left rail carries the connection state at a glance; the badge spells it out.
const statusRail: Record<Integration['status'], string> = {
  connected: 'border-l-accent',
  syncing: 'border-l-info',
  error: 'border-l-danger',
  disconnected: 'border-l-border-strong',
};

const statusTone: Record<Integration['status'], BadgeTone> = {
  connected: 'success',
  syncing: 'info',
  error: 'danger',
  disconnected: 'neutral',
};

/**
 * One provider's card: connect form when there's no live connection,
 * status + import/disconnect controls when there is. `canManage` gates the
 * mutating controls only — GET is already visible to every member (doc 28
 * Phase 1 Permission Matrix — Integrations: Owner/Admin Manage, others View).
 */
function ProviderCard({
  workspaceId,
  provider,
  providerLabel,
  description,
  integration,
  latestImport,
  canManage,
  connect,
  manage,
  setup,
  comingSoon = false,
  icon,
}: {
  workspaceId: string;
  provider: string;
  providerLabel: string;
  description: string;
  integration: Integration | null;
  latestImport: ImportRun | null;
  canManage: boolean;
  connect: ReactNode;
  /** Replaces the default import/sync controls for a provider that has none (Website Tracking). */
  manage?: ReactNode;
  /** Extra provider-specific setup shown under the import/sync controls (WooCommerce webhooks). */
  setup?: ReactNode;
  /**
   * Launch readiness (onboarding v1): not yet available for new connections. No connect action is offered; an
   * existing connection keeps its controls and is labelled not yet verified.
   */
  comingSoon?: boolean;
  /** A generic glyph for providers that are not a named store platform, so they never share a tile letter with one. */
  icon?: ReactNode;
}) {
  const isLive = integration && integration.status !== 'disconnected';
  const status = integration?.status ?? 'disconnected';

  return (
    // A row, not a tile: identity and state on the left, the controls it unlocks on the right.
    <Card className={`overflow-hidden border-l-[3px] ${statusRail[status]}`}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 border-b border-border bg-accent-soft/40 px-5 py-4">
        <span aria-hidden className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-ink font-display text-lg text-ink-foreground shadow-panel">
          {icon ?? providerLabel.charAt(0)}
        </span>
        <div className="min-w-0 flex-1 basis-56">
          <h2 className="text-[15px] font-semibold text-foreground">{providerLabel}</h2>
          <p className="mt-0.5 text-[13px] leading-5 text-muted-foreground">{description}</p>
        </div>
        {comingSoon && !isLive ? (
          <StatusBadge tone="neutral" className="w-fit">
            Coming soon
          </StatusBadge>
        ) : (
          <StatusBadge tone={statusTone[status]} dot className="w-fit capitalize">
            {status}
          </StatusBadge>
        )}
      </div>
      <div className="px-5 py-5">
        {comingSoon && isLive && (
          <p className="mb-3 text-[13px] text-warning">Not yet verified with a real store — existing connection kept as is.</p>
        )}
        {comingSoon && !isLive ? (
          <p className="text-[13px] text-muted-foreground">Coming soon. {providerLabel} support is being verified with real stores before it opens for new connections.</p>
        ) : !canManage ? (
          <p className="text-[13px] text-muted-foreground">
            {status === 'error'
              ? 'This connection has an error, so store data may be out of date. Ask an owner or admin to fix it.'
              : isLive
                ? 'Connected. Ask an owner or admin to manage this integration.'
                : 'Not connected.'}
          </p>
        ) : isLive && manage ? (
          manage
        ) : isLive ? (
          <IntegrationActions
            workspaceId={workspaceId}
            provider={provider}
            providerLabel={providerLabel}
            status={integration.status}
            lastSyncedAt={integration.lastSyncedAt}
            lastSyncError={integration.lastSyncError}
            latestImport={latestImport}
          />
        ) : (
          connect
        )}
        {canManage && isLive && !manage && setup}
      </div>
    </Card>
  );
}


const OAUTH_ERROR_REASONS: Record<string, string> = {
  expired: 'That authorization link expired — try connecting again.',
  invalid_shop: 'Shopify returned an unexpected store domain.',
  invalid_signature: "Could not verify this request came from Shopify.",
  missing_code: 'Shopify did not send an authorization code.',
  token_exchange_failed: 'Shopify rejected the authorization code.',
  verification_failed: 'The new access token could not be verified against your store.',
  different_store: 'This workspace still holds data from a different Shopify store. Use a new workspace for this store.',
  owned_elsewhere: 'This Shopify store is already connected to another BRAYN workspace. Disconnect it there first, or contact support to move it.',
  webhook_registration_failed: 'Shopify connected, but its webhook subscriptions could not be registered. Connect again to retry.',
};

/** Doc19 Phase 8 — Integration Connection UI: Shopify + WooCommerce connect/status/import/disconnect. */
export default async function IntegrationsPage(props: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<{ shopify?: string; reason?: string }>;
}) {
  const [{ workspaceId }, searchParams] = await Promise.all([props.params, props.searchParams]);

  let integrations: Integration[], memberships: WorkspaceSummary[];
  try {
    [integrations, memberships] = await Promise.all([
      apiFetch(`/api/v1/workspaces/${workspaceId}/integrations`),
      apiFetch('/api/v1/users/me/workspaces'),
    ]);
  } catch (error) {
    if (error instanceof ApiError) {
      return <ApiErrorState status={error.status} message={error.message} backHref={`/workspace/${workspaceId}`} backLabel="Back to Workspace" />;
    }
    throw error;
  }

  const role = memberships.find((m) => m.id === workspaceId)?.role;
  const canManage = role === 'owner' || role === 'admin';

  const shopify = integrations.find((i) => i.provider === 'shopify') ?? null;
  const woocommerce = integrations.find((i) => i.provider === 'woocommerce') ?? null;
  const websiteTracking = integrations.find((i) => i.provider === 'website_tracking') ?? null;
  const websiteTrackingLive = websiteTracking !== null && websiteTracking.status !== 'disconnected';

  const flexype = integrations.find((i) => i.provider === 'flexype') ?? null;
  const flexypeLive = flexype !== null && flexype.status !== 'disconnected';
  // An existing connection keeps its controls even with the UI flag off.
  const flexypeAvailable = flexypeLive || flexypeUiEnabled();

  const woocommerceLive = woocommerce !== null && woocommerce.status !== 'disconnected';
  const shopifyLive = shopify !== null && shopify.status !== 'disconnected';
  const [shopifyImport, woocommerceImport, websiteTrackingSettings, woocommerceWebhookSettings, shopifyPixel, flexypeSettings] = await Promise.all([
    shopify && shopify.status !== 'disconnected' ? apiFetch(`/api/v1/workspaces/${workspaceId}/integrations/shopify/import`) : null,
    woocommerce && woocommerce.status !== 'disconnected' ? apiFetch(`/api/v1/workspaces/${workspaceId}/integrations/woocommerce/import`) : null,
    // Settings are owner/admin-only on the backend, same as the controls that use them.
    websiteTrackingLive && canManage ? (apiFetch(`/api/v1/workspaces/${workspaceId}/website-tracking/settings`) as Promise<WebsiteTrackingSettings>) : null,
    woocommerceLive && canManage
      ? (apiFetch(`/api/v1/workspaces/${workspaceId}/integrations/woocommerce/webhook-setup`) as Promise<WooCommerceWebhookSettings>)
      : null,
    // A pixel-status failure must never take the page down; the card simply stays hidden.
    shopifyLive && canManage
      ? (apiFetch(`/api/v1/workspaces/${workspaceId}/website-tracking/pixel`) as Promise<ShopifyPixelState>).catch(() => null)
      : null,
    flexypeLive && canManage
      ? (apiFetch(`/api/v1/workspaces/${workspaceId}/integrations/flexype/webhook-setup`) as Promise<FlexyPeWebhookSettings>)
      : null,
  ]);

  return (
    <main>
      <PageHeader title="Integrations" description="The stores BRAYN imports customers, orders and products from, and BRAYN's own website tracking." />

      <PageBody className="space-y-8">
        {searchParams.shopify === 'connected' && (
          <p role="status" className="rounded-lg bg-success/[0.07] px-3 py-2 text-[13px] text-success ring-1 ring-inset ring-success/20">
            Shopify connected.
          </p>
        )}
        {searchParams.shopify === 'error' && (
          <p role="alert" className="rounded-lg bg-danger/[0.06] px-3 py-2 text-[13px] text-danger ring-1 ring-inset ring-danger/20">
            {OAUTH_ERROR_REASONS[searchParams.reason ?? ''] ?? 'Could not connect Shopify. Please try again.'}
          </p>
        )}

      <SectionGroup icon={<IntegrationsIcon />} title="Commerce platform" description="Choose the platform your store runs on. BRAYN needs one connected store for customer intelligence.">
        <ProviderCard
          workspaceId={workspaceId}
          provider="shopify"
          providerLabel="Shopify"
          description="Customers, orders and products from your Shopify store."
          integration={shopify}
          latestImport={shopifyImport}
          canManage={canManage}
          connect={<ShopifyConnect workspaceId={workspaceId} />}
          setup={shopifyPixel && <ShopifyPixelSetup workspaceId={workspaceId} state={shopifyPixel} />}
        />

        <ProviderCard
          workspaceId={workspaceId}
          provider="woocommerce"
          providerLabel="WooCommerce"
          description="Customers, orders and products from your WooCommerce store."
          integration={woocommerce}
          latestImport={woocommerceImport}
          canManage={canManage}
          comingSoon
          connect={
            <ConnectForm
              workspaceId={workspaceId}
              provider="woocommerce"
              providerLabel="WooCommerce"
              fields={[
                { name: 'storeUrl', label: 'Store URL', placeholder: 'https://your-store.com' },
                { name: 'consumerKey', label: 'Consumer key', placeholder: 'ck_…' },
                { name: 'consumerSecret', label: 'Consumer secret', placeholder: 'cs_…', type: 'password' },
              ]}
            />
          }
          setup={woocommerceWebhookSettings && <WooCommerceWebhookSetup workspaceId={workspaceId} settings={woocommerceWebhookSettings} />}
        />

      </SectionGroup>

      <SectionGroup className="border-t border-border pt-8" icon={<CursorIcon />} title="Optional" description="Extra signals that enrich customer intelligence. None of these is required.">
        <ProviderCard
          workspaceId={workspaceId}
          provider="website_tracking"
          icon={<CursorIcon width={18} height={18} />}
          providerLabel="Website tracking"
          description="Storefront page views and activity, captured by BRAYN's own script."
          integration={websiteTracking}
          latestImport={null}
          canManage={canManage}
          connect={<WebsiteTrackingConnect workspaceId={workspaceId} />}
          manage={websiteTrackingSettings && <WebsiteTrackingSetup workspaceId={workspaceId} settings={websiteTrackingSettings} />}
        />

        <Card className="overflow-hidden border-l-[3px] border-l-border-strong" aria-label="Checkout provider">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3 border-b border-border bg-accent-soft/40 px-5 py-4">
            <span aria-hidden className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-ink text-ink-foreground shadow-panel">
              <OrderIcon width={18} height={18} />
            </span>
            <div className="min-w-0 flex-1 basis-56">
              <h2 className="text-[15px] font-semibold text-foreground">Checkout provider</h2>
              <p className="mt-0.5 text-[13px] leading-5 text-muted-foreground">
                Abandoned-checkout signals from a third-party checkout such as FlexyPe, if your store uses one.
              </p>
            </div>
            {flexypeAvailable ? (
              <StatusBadge tone={flexype ? statusTone[flexype.status] : 'neutral'} dot className="w-fit capitalize">
                {flexype?.status ?? 'disconnected'}
              </StatusBadge>
            ) : (
              <StatusBadge tone="neutral" className="w-fit">
                Coming soon
              </StatusBadge>
            )}
          </div>
          <div className="px-5 py-5">
            {!flexypeAvailable ? (
              <p className="text-[13px] text-muted-foreground">Optional — not needed to use BRAYN with your store. Setup will appear here when available.</p>
            ) : !canManage ? (
              <p className="text-[13px] text-muted-foreground">{flexypeLive ? 'Connected. Ask an owner or admin to manage this integration.' : 'Not connected.'}</p>
            ) : flexypeSettings ? (
              <FlexyPeSetup workspaceId={workspaceId} settings={flexypeSettings} />
            ) : (
              <FlexyPeConnect workspaceId={workspaceId} />
            )}
          </div>
        </Card>
      </SectionGroup>
      </PageBody>
    </main>
  );
}
