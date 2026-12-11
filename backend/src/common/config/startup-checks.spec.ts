import { describe, expect, it, vi } from 'vitest';
import type { StructuredLoggerService } from '../logging/structured-logger.service';
import { warnOnMissingProductionSecrets } from './startup-checks';
import type { Env } from '../../config/env.schema';

function makeEnv(overrides: Partial<Env>): Env {
  return {
    NODE_ENV: 'development',
    PORT: 3001,
    FRONTEND_URL: 'http://localhost:3000',
    BACKEND_URL: 'http://localhost:3001',
    AI_MODEL: 'gpt-5.6-luna',
    AI_SUPPORTED_MODELS: '',
    AI_WORKSPACE_DAILY_REQUEST_LIMIT: 500,
    AI_WORKSPACE_MAX_CONCURRENCY: 3,
    AI_CREDENTIAL_CHECKS_PER_HOUR: 20,
    AI_OPENAI_BASE_URL: 'https://api.openai.com/v1',
    SHOPIFY_CREDENTIAL_KEEPALIVE_ENABLED: 'false',
    AI_CUSTOMER_CONTEXT_MAX_TOKENS: 1000,
    RATE_LIMIT_WINDOW_SECONDS: 60,
    RATE_LIMIT_DEFAULT_MAX: 120,
    RATE_LIMIT_AI_MAX: 10,
    RATE_LIMIT_PUBLIC_MAX: 20,
    WEBSITE_EVENT_RATE_LIMIT_IP_MAX: 120,
    WEBSITE_EVENT_RATE_LIMIT_WORKSPACE_MAX: 6000,
    TRUST_PROXY_HOPS: 1,
    BRAYN_INTERNAL_CRON_SECRET: 'c'.repeat(64),
    ERASURE_HMAC_SECRET: 'e'.repeat(64),
    ERASURE_LEDGER_DATABASE_URL: 'postgres://ledger.example/ledger',
    ERASURE_LEDGER_CHECKPOINT_DATABASE_URL: 'postgres://checkpoint.example/checkpoint',
    ERASURE_LEDGER_GATE_INTERVAL_MS: 60_000,
    ERASURE_LEDGER_GRACE_MS: 600_000,
    ...overrides,
  };
}

function makeLoggerSpy() {
  return { event: vi.fn() } as unknown as StructuredLoggerService;
}

describe('warnOnMissingProductionSecrets', () => {
  it('does nothing outside of production', () => {
    const logger = makeLoggerSpy();

    warnOnMissingProductionSecrets(makeEnv({ NODE_ENV: 'development' }), logger);

    expect(logger.event).not.toHaveBeenCalled();
  });

  it('warns when production is missing required secrets', () => {
    const logger = makeLoggerSpy();

    warnOnMissingProductionSecrets(makeEnv({ NODE_ENV: 'production' }), logger);

    expect(logger.event).toHaveBeenCalledWith(
      'warn',
      expect.stringContaining('DATABASE_URL'),
      'StartupChecks',
      expect.objectContaining({
        missing: expect.arrayContaining(['DATABASE_URL', 'CLERK_SECRET_KEY', 'BRAYN_CREDENTIAL_ENCRYPTION_KEY', 'UPSTASH_REDIS_REST_URL', 'BRAYN_ENV']),
      }),
    );
  });

  it('warns about missing Upstash Redis specifically — RateLimitGuard fails open without it', () => {
    const logger = makeLoggerSpy();

    warnOnMissingProductionSecrets(
      makeEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://user:pass@host/db',
        CLERK_SECRET_KEY: 'sk_live_xxx',
        BRAYN_CREDENTIAL_ENCRYPTION_KEY: 'a'.repeat(64),
        BRAYN_ENV: 'production',
      }),
      logger,
    );

    expect(logger.event).toHaveBeenCalledWith(
      'warn',
      expect.stringContaining('UPSTASH_REDIS_REST_URL'),
      'StartupChecks',
      expect.objectContaining({ missing: ['UPSTASH_REDIS_REST_URL'] }),
    );
  });

  it('warns about missing BRAYN_ENV specifically — RateLimitGuard fails open without it (same as missing Redis)', () => {
    const logger = makeLoggerSpy();

    warnOnMissingProductionSecrets(
      makeEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://user:pass@host/db',
        CLERK_SECRET_KEY: 'sk_live_xxx',
        BRAYN_CREDENTIAL_ENCRYPTION_KEY: 'a'.repeat(64),
        UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
      }),
      logger,
    );

    expect(logger.event).toHaveBeenCalledWith(
      'warn',
      expect.stringContaining('BRAYN_ENV'),
      'StartupChecks',
      expect.objectContaining({ missing: ['BRAYN_ENV'] }),
    );
  });

  it('warns when production trusts no proxy hops — behind Render every IP-keyed rate limit would share the proxy IP', () => {
    const logger = makeLoggerSpy();

    warnOnMissingProductionSecrets(
      makeEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://user:pass@host/db',
        CLERK_SECRET_KEY: 'sk_live_xxx',
        BRAYN_CREDENTIAL_ENCRYPTION_KEY: 'a'.repeat(64),
        UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
        BRAYN_ENV: 'production',
        TRUST_PROXY_HOPS: 0,
      }),
      logger,
    );

    expect(logger.event).toHaveBeenCalledWith('warn', expect.any(String), 'StartupChecks', expect.objectContaining({ missing: ['TRUST_PROXY_HOPS'] }));
  });

  it('warns about a missing internal cron secret — the daily intelligence run endpoint would refuse every call', () => {
    const logger = makeLoggerSpy();

    warnOnMissingProductionSecrets(
      makeEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://user:pass@host/db',
        CLERK_SECRET_KEY: 'sk_live_xxx',
        BRAYN_CREDENTIAL_ENCRYPTION_KEY: 'a'.repeat(64),
        UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
        BRAYN_ENV: 'production',
        BRAYN_INTERNAL_CRON_SECRET: undefined,
      }),
      logger,
    );

    expect(logger.event).toHaveBeenCalledWith('warn', expect.any(String), 'StartupChecks', expect.objectContaining({ missing: ['BRAYN_INTERNAL_CRON_SECRET'] }));
  });

  it('warns about a missing erasure HMAC secret — customer erasure would refuse every request', () => {
    const logger = makeLoggerSpy();

    warnOnMissingProductionSecrets(
      makeEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://user:pass@host/db',
        CLERK_SECRET_KEY: 'sk_live_xxx',
        BRAYN_CREDENTIAL_ENCRYPTION_KEY: 'a'.repeat(64),
        UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
        BRAYN_ENV: 'production',
        ERASURE_HMAC_SECRET: undefined,
      }),
      logger,
    );

    expect(logger.event).toHaveBeenCalledWith('warn', expect.any(String), 'StartupChecks', expect.objectContaining({ missing: ['ERASURE_HMAC_SECRET'] }));
  });

  it('does not warn when production has all required secrets', () => {
    const logger = makeLoggerSpy();

    warnOnMissingProductionSecrets(
      makeEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://user:pass@host/db',
        CLERK_SECRET_KEY: 'sk_live_xxx',
        BRAYN_CREDENTIAL_ENCRYPTION_KEY: 'a'.repeat(64),
        UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
        BRAYN_ENV: 'production',
      }),
      logger,
    );

    expect(logger.event).not.toHaveBeenCalled();
  });
});
