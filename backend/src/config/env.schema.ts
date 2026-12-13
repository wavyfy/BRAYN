import { z } from 'zod';

/**
 * Canonical environment variable schema for the BRAYN backend.
 *
 * Only variables tied to a locked technology decision (see
 * "29. BRAYN Technology Stack, Engineering Standards & Exclusions") are
 * defined here. Variables tied to an unresolved product/architecture
 * decision (cloud/region, billing provider) must not be added until that decision
 * is locked. AI provider/model policy is locked (doc 02 Pre-Implementation
 * Decisions, Resolved) — OpenAI, default model below.
 *
 * Most external-service variables are optional at this stage: wiring them
 * into actual clients happens in the Database/Security foundation steps,
 * not project structure. Actual values are provisioned by the developer
 * locally / by the platform in each environment — never committed.
 */
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3001),

  // Primary database — PostgreSQL via Neon, pgvector for retrieval (doc 29 §8, §10)
  DATABASE_URL: z.string().url().optional(),

  // Authentication — Clerk (doc 29 §11)
  CLERK_SECRET_KEY: z.string().optional(),
  CLERK_PUBLISHABLE_KEY: z.string().optional(),

  // Object storage — Cloudflare R2 (doc 29 §12)
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().optional(),

  // Redis — Upstash (doc 29 §13)
  UPSTASH_REDIS_REST_URL: z.string().url().optional(),
  UPSTASH_REDIS_REST_TOKEN: z.string().optional(),

  // Observability — Sentry (doc 29 §21)
  SENTRY_DSN: z.string().url().optional(),

  // Provider credential encryption — app-level AES-256-GCM (doc 18 Secrets).
  // 64-character hex string (32 raw bytes), e.g. `openssl rand -hex 32`.
  BRAYN_CREDENTIAL_ENCRYPTION_KEY: z.string().optional(),

  // Frontend origin allowed to call this API (CORS) — doc 29 §7 Next.js frontend
  FRONTEND_URL: z.string().url().default('http://localhost:3000'),

  // This API's own public origin — used to build the Shopify OAuth
  // redirect_uri, which must exactly match the URL registered as an
  // Allowed redirection URL in the Shopify Dev Dashboard.
  BACKEND_URL: z.string().url().default('http://localhost:3001'),

  // Shopify OAuth app credentials (Dev Dashboard — doc 06/20 Shopify auth).
  // Optional: absent in environments that don't need a real Shopify
  // connection (e.g. most test runs); ShopifyOAuthService fails closed if
  // an OAuth route is actually invoked without them configured.
  SHOPIFY_APP_CLIENT_ID: z.string().optional(),
  SHOPIFY_APP_CLIENT_SECRET: z.string().optional(),
  // Shopify credential keep-alive inside the daily intelligence run (refresh-token renewal + shop-id backfill — Admin
  // API calls and credential writes). OFF unless explicitly 'true' on that backend: deploying code never enables it.
  // Exactly 'true' | 'false'; anything else fails startup rather than guessing.
  SHOPIFY_CREDENTIAL_KEEPALIVE_ENABLED: z.enum(['true', 'false']).default('false'),
  // Provisions the BRAYN web pixel (Shopify's own analytics pixel, consent-gated by Shopify) for a shop. OFF unless
  // exactly 'true': deploying code never changes how any existing merchant is tracked. Needs the pixel extension to be
  // deployed in the Shopify app and the app's write_pixels / read_customer_events scopes granted on the shop.
  SHOPIFY_WEB_PIXEL_ENABLED: z.enum(['true', 'false']).default('false'),
  // Enables document endpoints and Analyst document retrieval after the knowledge migration is applied.
  BRAYN_KNOWLEDGE_DOCUMENTS_ENABLED: z.enum(['true', 'false']).default('false'),

  // Billing (domains/billing). Razorpay, Test Mode only: there is no 'live' value, and a key id that is not
  // `rzp_test_` is ignored. Both switches are OFF unless set exactly; deploying code never enables them.
  BRAYN_BILLING_PAYMENTS: z.enum(['off', 'test']).default('off'),
  BRAYN_BILLING_ENFORCEMENT: z.enum(['true', 'false']).default('false'),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  // JSON of prices and limits per tier, see .env.example. Unset or invalid: nothing can be bought.
  BRAYN_BILLING_CATALOG: z.string().optional(),
  // Operator-only secret for creating and revoking complimentary codes. Unset → those endpoints answer 503.
  BRAYN_BILLING_ADMIN_SECRET: z.string().min(32).optional(),

  // AI provider — OpenAI (locked, doc 02 / doc 12). BYOK (workspace_ai_credentials) is gated by BRAYN_BYOK_ENABLED,
  // on only for exactly 'true'. ON: every workspace supplies its own key and a merchant request never runs on a
  // platform-funded key (OPENAI_API_KEY is ignored). OFF (default): the pre-BYOK behaviour — the deployment
  // OPENAI_API_KEY, failing closed if it is absent. Turning BYOK on is an explicit deployment step after acceptance.
  BRAYN_BYOK_ENABLED: z.enum(['true', 'false']).default('false'),
  // Non-empty when present — a blank secret is a misconfiguration, not "unset". Used only while BYOK is off.
  OPENAI_API_KEY: z.string().min(1).optional(),
  // Models a workspace may select; AI_MODEL is always included and is the default for new credentials.
  AI_SUPPORTED_MODELS: z.string().default(''),
  // Per-workspace usage controls on the merchant's own key: requests per UTC day, and concurrent requests per
  // API instance.
  AI_WORKSPACE_DAILY_REQUEST_LIMIT: z.coerce.number().int().positive().default(500),
  AI_WORKSPACE_MAX_CONCURRENCY: z.coerce.number().int().positive().default(3),
  // Live key checks (validate/save/model change) per user per hour, counted in PostgreSQL so the bound holds across
  // instances and without Redis.
  AI_CREDENTIAL_CHECKS_PER_HOUR: z.coerce.number().int().positive().default(20),
  // The only endpoint merchant keys are sent to. Set explicitly so the SDK's own OPENAI_BASE_URL env default can
  // never redirect them. HTTPS required; plain HTTP only for a loopback stub in local testing.
  AI_OPENAI_BASE_URL: z
    .string()
    .url()
    .default('https://api.openai.com/v1')
    .refine((value) => {
      const url = new URL(value);
      return url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
    }, 'AI_OPENAI_BASE_URL must use https (http is allowed only for a loopback test stub).'),
  // Default model — doc 12 "Model/provider selection should be
  // configurable through the AI Gateway", never hard-coded in an adapter.
  AI_MODEL: z.string().min(1).default('gpt-5.6-luna'),
  // Slice 4.3 — budget (estimated tokens, ~4 chars each) for the merchant-notes block (preferences + memory) in customer-scoped AI context.
  AI_CUSTOMER_CONTEXT_MAX_TOKENS: z.coerce.number().int().positive().default(1000),

  // Rate limiting (doc19 Phase 17 hardening; doc29 §13 — Upstash Redis is
  // approved by name for "rate limiting"). Shared/durable counters via
  // UPSTASH_REDIS_REST_URL/TOKEN above, not in-memory — this API can run
  // as more than one instance (doc29 §19 Render), and an in-memory
  // counter would under-count real traffic across instances. First-pass,
  // config-overridable limits — see RateLimitGuard's doc comment for the
  // reasoning behind each default.
  RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),
  RATE_LIMIT_DEFAULT_MAX: z.coerce.number().int().positive().default(120),
  RATE_LIMIT_AI_MAX: z.coerce.number().int().positive().default(10),
  RATE_LIMIT_PUBLIC_MAX: z.coerce.number().int().positive().default(20),
  // Website-event intake (`@SkipRateLimit()` — its own limits, see
  // WebsiteEventIngestService): per caller IP across all workspaces, and
  // per workspace once the write key is verified. Same window as above.
  WEBSITE_EVENT_RATE_LIMIT_IP_MAX: z.coerce.number().int().positive().default(120),
  WEBSITE_EVENT_RATE_LIMIT_WORKSPACE_MAX: z.coerce.number().int().positive().default(6000),

  // Number of reverse-proxy hops in front of this API whose
  // X-Forwarded-For entries are trusted (Fastify `trustProxy` as a hop
  // count). `request.ip` becomes the entry that many hops in from the
  // right, so anything a client puts on the left of the header is ignored
  // — never "trust everything" (Render only appends to a client-supplied
  // X-Forwarded-For). 0 = trust none: `request.ip` is the socket peer,
  // which behind Render is the proxy itself, so every IP-keyed rate limit
  // collapses into one bucket — hence the production startup warning. Set
  // it to the `forwardedHops` value the HTTP log shows for a plain request
  // (no client-set X-Forwarded-For) to the deployed service.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),

  // Explicit deployment identifier for rate-limit Redis key namespacing
  // (doc19 Phase 17 hardening) — deliberately NOT NODE_ENV: Render can run
  // more than one BRAYN service (e.g. a staging deploy) with
  // NODE_ENV=production, which would otherwise collapse distinct
  // deployments into the same Redis key namespace. No default: RateLimitGuard
  // treats a missing value the same as missing Redis config (fails open)
  // rather than guessing a namespace — see RateLimitGuard's own doc comment.
  BRAYN_ENV: z.enum(['development', 'production']).optional(),

  // Bearer secret the scheduled job (Render Cron Job) sends to the internal
  // daily intelligence run endpoint (Milestone #5 D2). Unset → that endpoint
  // fails closed (503). e.g. `openssl rand -hex 32`, distinct per environment.
  BRAYN_INTERNAL_CRON_SECRET: z.string().min(32).optional(),

  // Bearer secret for the operator-only Shopify webhook-subscription migration endpoint (backend address moves).
  // Deliberately separate from the cron secret and unset by default → the endpoint is disabled (503); set it on
  // both backends only for a migration window, then remove it.
  SHOPIFY_WEBHOOK_MIGRATION_SECRET: z.string().min(32).optional(),

  // Bearer secret for the read-only daily-run freshness check polled by an external uptime monitor (missed-run
  // alerting that doesn't depend on the scheduler it watches). Deliberately separate from the cron secret: the monitor
  // can read freshness but never start a run. Unset → that endpoint answers 503 (fail closed).
  BRAYN_MONITOR_SECRET: z.string().min(32).optional(),

  // Keys the HMACs of erased customers' identifiers (ErasedIdentifierService). Dedicated — never the credential
  // encryption key. Unset → customer erasure fails closed (503), and ingestion fails closed for any workspace that
  // already has erased identifiers. Do NOT rotate: stored HMACs can't be re-keyed, so a new value makes ingestion
  // for those workspaces fail closed. e.g. `openssl rand -hex 32`, distinct per environment.
  ERASURE_HMAC_SECRET: z.string().min(32).optional(),

  // Read only to refuse it: the OpenAI SDK merges this env var into every request AFTER the auth header, so with BYOK
  // on it could replace a merchant's key with another (e.g. the platform's) or attach an organisation/project.
  OPENAI_CUSTOM_HEADERS: z.string().optional(),
}).refine((env) => !(env.BRAYN_BYOK_ENABLED === 'true' && env.OPENAI_CUSTOM_HEADERS !== undefined), {
  message: 'OPENAI_CUSTOM_HEADERS must not be set while BRAYN_BYOK_ENABLED=true (it can override workspace API keys).',
  path: ['OPENAI_CUSTOM_HEADERS'],
});

export type Env = z.infer<typeof envSchema>;
