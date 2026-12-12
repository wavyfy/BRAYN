/**
 * BRAYN web pixel core: maps Shopify standard customer events to BRAYN website events and sends them only while the
 * visitor's analytics consent is granted. Pure (no Shopify import) so it is unit-testable; src/index.ts wires it to
 * Shopify's `register` API. Not deployed or registered.
 *
 * Privacy rules enforced here:
 * - deny by default: nothing is sent until consent is known to be granted, and again as soon as it is withdrawn;
 * - no identifiers are created or stored — Shopify's own `clientId` is the visitor id, Shopify's event `id` the event id;
 * - URLs are reduced to origin + path (no query string, fragment or credentials; checkout/order/account path tails are
 *   redacted), and search terms are never sent;
 * - no PII is read: checkout email/phone/address are never forwarded, and no identity_signal is sent (those need a
 *   merchant-server HMAC signature, which a pixel cannot hold).
 */

export interface PixelSettings {
  apiBase?: string;
  workspaceId?: string;
  pixelToken?: string;
}

export interface ShopifyPixelEvent {
  id?: string;
  clientId?: string;
  timestamp?: string;
  context?: { document?: { location?: { href?: string }; referrer?: string; title?: string } };
  data?: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- Shopify's payloads are provider-shaped
}

export type BraynEventType = 'page_view' | 'product_view' | 'search' | 'cart' | 'checkout';

export interface BraynEvent {
  visitorId: string;
  sessionId: string;
  eventId: string;
  eventType: BraynEventType;
  occurredAt?: string;
  payload: Record<string, unknown>;
}

/** Shopify standard event name -> BRAYN event type. Anything not listed is never sent. */
export const EVENT_MAP: Record<string, BraynEventType> = {
  page_viewed: 'page_view',
  product_viewed: 'product_view',
  search_submitted: 'search',
  product_added_to_cart: 'cart',
  checkout_started: 'checkout',
  checkout_completed: 'checkout',
};

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** The server rejects a whole event whose payload exceeds 4 KB; clip free text so one long title never drops an event. */
const MAX_TEXT = 500;
const clip = (value: unknown, max = MAX_TEXT): string | undefined => (typeof value === 'string' ? value.slice(0, max) : undefined);
/** Mirrors backend `pixel-payload.ts`: no query string, fragment, credentials, or checkout/order/account path tail. */
const SENSITIVE_PATH = /\/(checkouts?|orders?|account|invoices?|authentication|cart\/c|gift_cards)(\/.*)$/i;
const safeUrl = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const match = /^(https?:\/\/[^/@\s]+)(\/[^\s]*)?$/i.exec(value.split('#')[0]!.split('?')[0]!);
  return match ? `${match[1]}${(match[2] ?? '/').replace(SENSITIVE_PATH, '/$1/[redacted]')}`.slice(0, MAX_TEXT) : undefined;
};
/** Referrer is reduced to its origin: its path/query can carry search terms or identifiers. */
const originOf = (value: unknown): string | undefined => {
  const url = safeUrl(value);
  try {
    return url ? new URL(url).origin : undefined;
  } catch {
    return undefined;
  }
};
const idOf = (value: unknown): string | undefined => (typeof value === 'string' || typeof value === 'number' ? String(value).slice(0, 128) : undefined);
const num = (value: unknown): number | undefined => {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
};

export function toBraynEvent(name: string, event: ShopifyPixelEvent): BraynEvent | null {
  const eventType = EVENT_MAP[name];
  const clientId = event.clientId;
  const eventId = event.id;
  if (!eventType || !clientId || !eventId || !ID_PATTERN.test(clientId) || !ID_PATTERN.test(eventId)) return null;
  const day = (event.timestamp ?? '').slice(0, 10).replace(/-/g, '');
  const document = event.context?.document;
  const url = safeUrl(document?.location?.href);
  // A title can carry what the path hid (an order name on a status page): omit it wherever the URL was redacted.
  const payload: Record<string, unknown> = { url, title: url?.includes('[redacted]') ? undefined : clip(document?.title, 200) };
  if (name === 'page_viewed') payload.referrer = originOf(document?.referrer);
  if (name === 'product_viewed') payload.productId = idOf(event.data?.productVariant?.product?.id ?? event.data?.productVariant?.id);
  // Search terms are free text and can hold PII (an email, a name): only the result count is kept.
  if (name === 'search_submitted') payload.resultCount = num(event.data?.searchResult?.productVariants?.length);
  if (name === 'product_added_to_cart') {
    payload.action = 'add';
    payload.productId = idOf(event.data?.cartLine?.merchandise?.product?.id ?? event.data?.cartLine?.merchandise?.id);
    payload.quantity = num(event.data?.cartLine?.quantity);
  }
  if (name === 'checkout_started' || name === 'checkout_completed') {
    payload.stage = name === 'checkout_completed' ? 'completed' : 'started';
    payload.total = num(event.data?.checkout?.totalPrice?.amount);
    payload.currency = clip(event.data?.checkout?.currencyCode, 8);
  }
  return {
    visitorId: clientId,
    // Shopify gives no session id; one visitor-day is the nearest stable, storage-free approximation.
    sessionId: day ? `${clientId}-${day}`.slice(0, 128) : clientId,
    eventId,
    eventType,
    occurredAt: event.timestamp,
    payload,
  };
}

export interface PixelDeps {
  settings: PixelSettings;
  /** Current analytics consent as Shopify reports it. Anything but `true` means denied. */
  analyticsAllowed: () => boolean;
  /** POST a text/plain body to url; resolves when handed off. Never throws into the storefront. */
  post: (url: string, body: string) => void | Promise<void>;
}

export function createPixel(deps: PixelDeps) {
  const { apiBase, workspaceId, pixelToken } = deps.settings;
  const configured = Boolean(apiBase && workspaceId && pixelToken);
  // The token goes in the request BODY, never the URL: URLs are logged by proxies and tooling, bodies are not.
  const url = configured ? `${apiBase}/api/v1/workspaces/${encodeURIComponent(workspaceId!)}/website-events/pixel` : '';

  return {
    async handle(name: string, event: ShopifyPixelEvent): Promise<boolean> {
      if (!configured || deps.analyticsAllowed() !== true) return false;
      const mapped = toBraynEvent(name, event);
      if (!mapped) return false;
      try {
        await deps.post(url, JSON.stringify({ ...mapped, token: pixelToken }));
        return true;
      } catch {
        return false; // a tracking failure must never reach the storefront
      }
    },
  };
}
