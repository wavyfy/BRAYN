import type { Env } from '../../config/env.schema';
import type { StructuredLoggerService } from '../logging/structured-logger.service';

/**
 * Secrets a production deploy needs to actually function once their
 * owning foundation step wires them in. Local/dev/test runs are expected
 * to have most of these unset — this only guards a genuinely
 * misconfigured production deploy, and warns rather than crashes so it
 * never blocks earlier-phase work that doesn't need them yet.
 *
 * See "18. BRAYN Security, Observability & Reliability" (Secrets).
 */
const REQUIRED_IN_PRODUCTION: ReadonlyArray<keyof Env> = [
  'DATABASE_URL',
  'CLERK_SECRET_KEY',
  'BRAYN_CREDENTIAL_ENCRYPTION_KEY',
  // Doc19 Phase 17 hardening — without this, RateLimitGuard fails open
  // (see its own doc comment) and production silently runs unprotected.
  'UPSTASH_REDIS_REST_URL',
  // Doc19 Phase 17 hardening follow-up — without this, RateLimitGuard also
  // fails open (no environment to namespace the Redis key with), same as
  // missing Redis itself — deliberately not inferred from NODE_ENV, since
  // more than one Render service can run NODE_ENV=production.
  'BRAYN_ENV',
  // 0 (the default) behind Render's proxy means every IP-keyed rate limit
  // shares the proxy's IP — see the env schema's own comment.
  'TRUST_PROXY_HOPS',
  // Milestone #5 D2 — without this the daily intelligence run endpoint
  // refuses every call (fails closed), so daily recalculation never runs.
  'BRAYN_INTERNAL_CRON_SECRET',
  // Stage 10 customer erasure — without it erasure fails closed (503).
  'ERASURE_HMAC_SECRET',
  // Doc 33 restore-safe erasure — without the ledger every erasure fails closed (503) and revocations are unrecorded;
  // without the checkpoint a truncated ledger tail cannot be detected.
  'ERASURE_LEDGER_DATABASE_URL',
  'ERASURE_LEDGER_CHECKPOINT_DATABASE_URL',
];

export function warnOnMissingProductionSecrets(env: Env, logger: StructuredLoggerService): void {
  if (env.NODE_ENV !== 'production') {
    return;
  }

  const missing = REQUIRED_IN_PRODUCTION.filter((key) => !env[key]);
  if (missing.length > 0) {
    logger.event('warn', `Running in production without: ${missing.join(', ')}`, 'StartupChecks', {
      missing,
    });
  }
}
