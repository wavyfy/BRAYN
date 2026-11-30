import type { IntegrationProvider } from './dto/connect-integration.schema';
import type { NormalizedCustomer } from '../commerce/customer.service';
import type { NormalizedProduct } from '../commerce/product.service';
import type { NormalizedFulfillment, NormalizedOrder, NormalizedRefund } from '../commerce/order.service';
import type { NormalizedCollect, NormalizedCollection } from '../commerce/collection.service';

/** A webhook payload the adapter recognized and normalized (doc 21 — External → Internal Conversion). */
export interface ParsedWebhookEvent {
  /** Provider-supplied event/delivery id, used for webhook deduplication (doc 21 — Webhook Idempotency). */
  externalEventId: string;
  eventType: string;
  payload: unknown;
  /**
   * The commerce store the delivery says it belongs to. When set, WebhookIngestService accepts the delivery only if the
   * workspace's connected `store.provider` integration has this store domain (or a recorded alias). A signal source
   * bound to another provider's store (FlexyPe → its Shopify store) is rejected on mismatch; a delivery naming its own
   * provider (Shopify business webhooks) is quarantined instead. Omitted → no store check.
   */
  store?: { provider: IntegrationProvider; domain: string };
}

/**
 * A checkout lifecycle signal from an external checkout source (doc06 "External Checkout & Payment Signal Sources";
 * doc21 "External Checkout & Payment Lifecycle Events"). Signal only: never a commerce order or customer record.
 * Personal data is limited to the two identifiers identity linking may use (email, E.164 phone).
 */
export interface NormalizedCheckoutSignal {
  kind: 'abandoned';
  /** Provider checkout session id — the correlation key to the commerce order (FlexyPe: order note attribute "FlexyPe Session ID"). */
  sessionId: string;
  /** Last lifecycle stage the provider reports, verbatim (e.g. FlexyPe `PAYMENT_INITIATED`) — never upgraded to a more specific payment outcome. */
  stage: string;
  occurredAt: string;
  shopDomain: string;
  currency: string | null;
  email: string | null;
  phone: string | null;
  customerType: 'NEW' | 'REPEAT' | null;
  items: Array<{ productExternalId: string | null; variantExternalId: string | null; quantity: number; totalPrice: string | null }>;
}

/**
 * The normalized shape a `parseWebhookEvent` implementation puts in
 * `ParsedWebhookEvent.payload` when the delivery is a commerce record
 * change — the same BRAYN domain model `fetchCustomers`/`fetchProducts`/
 * `fetchOrders` produce, so a single record from a webhook and a page from
 * an import both flow through the same commerce-service upsert.
 */
export type WebhookResourceEvent =
  | { resource: 'customer'; data: NormalizedCustomer }
  | { resource: 'product'; data: NormalizedProduct }
  | { resource: 'order'; data: NormalizedOrder }
  | { resource: 'fulfillment'; data: NormalizedFulfillment & { orderExternalId: string } }
  | { resource: 'refund'; data: NormalizedRefund & { orderExternalId: string } }
  | { resource: 'collection'; data: NormalizedCollection }
  | { resource: 'checkout'; data: NormalizedCheckoutSignal };

export function isWebhookResourceEvent(value: unknown): value is WebhookResourceEvent {
  return typeof value === 'object' && value !== null && 'resource' in value && 'data' in value;
}

/** One page of a paginated initial-import fetch (doc 20 — Initial Import: pagination). */
export interface CustomerPage {
  customers: NormalizedCustomer[];
  /** Opaque provider cursor for the next page, or null when this was the last page. */
  nextCursor: string | null;
}

/** One page of a paginated product-import fetch (doc 20 — Initial Import: pagination). */
export interface ProductPage {
  products: NormalizedProduct[];
  /** Opaque provider cursor for the next page, or null when this was the last page. */
  nextCursor: string | null;
}

/** One page of a paginated order-import fetch (doc 20 — Initial Import: pagination). */
export interface OrderPage {
  orders: NormalizedOrder[];
  /** Opaque provider cursor for the next page, or null when this was the last page. */
  nextCursor: string | null;
}

/** One page of a paginated collection-import fetch (doc 20 — Initial Import: pagination). */
export interface CollectionPage {
  collections: NormalizedCollection[];
  /** Opaque provider cursor for the next page, or null when this was the last page. */
  nextCursor: string | null;
}

/** One page of a paginated product-collection membership fetch (doc 20 — Initial Import: pagination). */
export interface CollectPage {
  collects: NormalizedCollect[];
  /** Opaque provider cursor for the next page, or null when this was the last page. */
  nextCursor: string | null;
}

/**
 * Scopes a fetch to records changed since a point in time (doc 06/20 —
 * Incremental Synchronization: after initial import, poll for what a
 * provider says changed rather than re-walking every record). Omitted
 * entirely by initial-import and reconciliation callers, who want
 * everything.
 */
export interface FetchOptions {
  updatedAtMin?: Date;
}

/**
 * Contract every provider integration implements (doc 20 — Common
 * Integration Contract). Provider-specific API clients, payload shapes and
 * quirks stay behind this boundary so core BRAYN domains never depend on
 * them directly (doc 06 — Provider Isolation, doc 03 rule 11).
 *
 * Phase 3 defines and tests this contract in isolation. Concrete adapters
 * (Shopify, WooCommerce, …) that implement it land in Phase 4 — see doc 19.
 */
export interface ProviderAdapter {
  readonly provider: IntegrationProvider;

  /**
   * Verifies that `credentials` still authenticate against the provider
   * (doc 20 — Connection verification). Must not throw for an ordinary
   * "credentials rejected" outcome — that is a `false` result, not an
   * exception; reserve throwing for unexpected/unclassified failures.
   */
  verifyConnection(credentials: Record<string, string>): Promise<boolean>;

  /**
   * Re-mints credentials that carry their own expiry (some grant types —
   * e.g. Shopify's client-credentials grant — issue short-lived tokens
   * with no separate refresh_token, unlike an OAuth refresh_token flow).
   * Optional: a provider/credential shape that never expires (WooCommerce,
   * Shopify's authorization-code token as BRAYN requests it today)
   * implements neither. Called by IntegrationService.getCredentials()
   * generically off `credentials.expiresAt` — must return `null` for an
   * ordinary "not applicable to this credential" case, not throw.
   */
  refreshCredentials?(credentials: Record<string, string>): Promise<Record<string, string> | null>;

  /**
   * Webhook support (doc 21 — Webhook Contract). Optional: "supports
   * where applicable" — a provider without webhooks implements neither.
   */

  /** Verifies the delivery's authenticity (e.g. an HMAC signature header) using this integration's stored secret. */
  verifyWebhookSignature?(rawBody: string, headers: Record<string, string>, secret: string): boolean;

  /**
   * Parses and normalizes a verified payload. `headers` carries whatever
   * the provider only puts in headers, not the body (e.g. Shopify's event
   * topic and delivery id). Returns null for a delivery type BRAYN
   * doesn't act on (doc 21 — "process only relevant events").
   */
  parseWebhookEvent?(rawBody: string, headers: Record<string, string>): ParsedWebhookEvent | null;

  /**
   * Where this provider's webhook signing secret comes from, when it isn't
   * simply the integration's stored `credentials.webhookSecret` (e.g. an
   * app-level secret shared by every install). Omitted → that stored field.
   */
  resolveWebhookSecret?(credentials: Record<string, string> | null): string | null;

  /** The provider-verified stable store id behind these credentials (Shopify). Throws when it cannot be read. */
  fetchShopIdentity?(credentials: Record<string, string>): Promise<{ shopId: string }>;

  /**
   * What to store when credentials are re-entered for an existing connection
   * (`IntegrationService.connectCredentials`, after `verifyConnection` passed):
   * `next` plus anything from `previous` that must survive, e.g. a webhook
   * secret the merchant already configured at the provider. Omitted → `next`
   * replaces the stored credentials as-is.
   */
  mergeReconnectCredentials?(previous: Record<string, string> | null, next: Record<string, string>): Record<string, string>;

  /**
   * Initial-import support (doc 20 — Initial Import). Optional: a provider
   * without commerce customer data (e.g. Website Tracking, WhatsApp)
   * implements neither. Fetches one page starting at `cursor` (undefined
   * for the first page); must throw `ProviderError` for infrastructure
   * failures, same convention as `verifyConnection`.
   */
  fetchCustomers?(credentials: Record<string, string>, cursor?: string, options?: FetchOptions): Promise<CustomerPage>;

  /** Same contract as `fetchCustomers`, for product/variant data. */
  fetchProducts?(credentials: Record<string, string>, cursor?: string, options?: FetchOptions): Promise<ProductPage>;

  /** Same contract as `fetchCustomers`, for order/line-item data. */
  fetchOrders?(credentials: Record<string, string>, cursor?: string, options?: FetchOptions): Promise<OrderPage>;

  /** Same contract as `fetchCustomers`, for collection data. */
  fetchCollections?(credentials: Record<string, string>, cursor?: string, options?: FetchOptions): Promise<CollectionPage>;

  /**
   * Same contract as `fetchCustomers`, for product-collection membership
   * links — its own top-level fetch, not embedded in `fetchCollections`'
   * pages (doc 20 — "Required customer/order relationships" extends to
   * this: collection membership needs both sides already imported).
   */
  fetchCollects?(credentials: Record<string, string>, cursor?: string, options?: FetchOptions): Promise<CollectPage>;
}
