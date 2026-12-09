import type { ReactNode } from 'react';
import { apiFetch, ApiError } from '@/lib/api';
import { Card } from '@/components/ui/card';
import { ApiErrorState } from '@/components/api-error-state';
import { PageBody, PageHeader } from '@/components/ui/page-header';
import { StatusBadge, type BadgeTone } from '@/components/ui/status-badge';
import { CursorIcon, OrderIcon } from '@/components/ui/icons';
import { ConnectForm } from './connect-form';
import { ShopifyConnect } from './shopify-connect';
import { IntegrationActions, type ImportRun } from './integration-actions';
import { WooCommerceWebhookSetup, type WooCommerceWebhookSettings } from './woocommerce-webhook-setup';
import { WebsiteTrackingConnect, WebsiteTrackingSetup, type WebsiteTrackingSettings } from './website-tracking-setup';

type Integration = {
  id: string;
  provider: string;
  status: 'connected' | 'disconnected' | 'syncing' | 'error';
  lastSyncedAt: string | null;
  lastSyncError: string | null;
};
type WorkspaceSummary = { id: string; role: string };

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
    <Card className="grid grid-cols-1 overflow-hidden lg:grid-cols-[280px_minmax(0,1fr)]">
      <div className="flex flex-col gap-3 px-5 py-5">
        <div className="flex min-w-0 items-start gap-3">
          <span aria-hidden className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-ink font-display text-lg text-ink-foreground">
            {icon ?? providerLabel.charAt(0)}
          </span>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">{providerLabel}</h2>
            <p className="mt-0.5 text-[13px] leading-5 text-muted-foreground">{description}</p>
          </div>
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
      <div className="border-t border-border bg-subtle/40 px-5 py-5 lg:border-l lg:border-t-0">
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

  const woocommerceLive = woocommerce !== null && woocommerce.status !== 'disconnected';
  const [shopifyImport, woocommerceImport, websiteTrackingSettings, woocommerceWebhookSettings] = await Promise.all([
    shopify && shopify.status !== 'disconnected' ? apiFetch(`/api/v1/workspaces/${workspaceId}/integrations/shopify/import`) : null,
    woocommerce && woocommerce.status !== 'disconnected' ? apiFetch(`/api/v1/workspaces/${workspaceId}/integrations/woocommerce/import`) : null,
    // Settings are owner/admin-only on the backend, same as the controls that use them.
    websiteTrackingLive && canManage ? (apiFetch(`/api/v1/workspaces/${workspaceId}/website-tracking/settings`) as Promise<WebsiteTrackingSettings>) : null,
    woocommerceLive && canManage
      ? (apiFetch(`/api/v1/workspaces/${workspaceId}/integrations/woocommerce/webhook-setup`) as Promise<WooCommerceWebhookSettings>)
      : null,
  ]);

  return (
    <main>
      <PageHeader title="Integrations" description="The stores BRAYN imports customers, orders and products from, and BRAYN's own website tracking." />

      <PageBody className="space-y-4">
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

      <h2 className="text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">Commerce platform</h2>
      <p className="-mt-2 text-[13px] text-muted-foreground">Choose the platform your store runs on. BRAYN needs one connected store for customer intelligence.</p>
      <div className="grid grid-cols-1 gap-4">
        <ProviderCard
          workspaceId={workspaceId}
          provider="shopify"
          providerLabel="Shopify"
          description="Customers, orders and products from your Shopify store."
          integration={shopify}
          latestImport={shopifyImport}
          canManage={canManage}
          connect={<ShopifyConnect workspaceId={workspaceId} />}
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

      </div>

      <h2 className="pt-4 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">Optional</h2>
      <p className="-mt-2 text-[13px] text-muted-foreground">Extra signals that enrich customer intelligence. None of these is required.</p>
      <div className="grid grid-cols-1 gap-4">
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

        <Card className="grid grid-cols-1 overflow-hidden lg:grid-cols-[280px_minmax(0,1fr)]" aria-label="Checkout provider">
          <div className="flex flex-col gap-3 px-5 py-5">
            <div className="flex min-w-0 items-start gap-3">
              <span aria-hidden className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-ink text-ink-foreground">
                <OrderIcon width={18} height={18} />
              </span>
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-foreground">Checkout provider</h2>
                <p className="mt-0.5 text-[13px] leading-5 text-muted-foreground">
                  Abandoned-checkout signals from a third-party checkout such as FlexyPe, if your store uses one.
                </p>
              </div>
            </div>
            <StatusBadge tone="neutral" className="w-fit">
              Coming soon
            </StatusBadge>
          </div>
          <div className="border-t border-border bg-subtle/40 px-5 py-5 lg:border-l lg:border-t-0">
            <p className="text-[13px] text-muted-foreground">Optional — not needed to use BRAYN with your store. Setup will appear here when available.</p>
          </div>
        </Card>
      </div>
      </PageBody>
    </main>
  );
}
