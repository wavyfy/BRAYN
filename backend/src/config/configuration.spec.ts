import { describe, expect, it, afterEach } from 'vitest';
import { loadConfiguration } from './configuration';

describe('loadConfiguration', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('applies defaults when optional variables are absent', () => {
    process.env = { NODE_ENV: 'test' } as NodeJS.ProcessEnv;

    const config = loadConfiguration();

    expect(config.NODE_ENV).toBe('test');
    expect(config.PORT).toBe(3001);
    expect(config.DATABASE_URL).toBeUndefined();
    expect(config.AI_MODEL).toBe('gpt-5.6-luna');
    expect(config.AI_WORKSPACE_DAILY_REQUEST_LIMIT).toBe(500);
    expect(config.AI_WORKSPACE_MAX_CONCURRENCY).toBe(3);
  });

  it('Shopify credential keep-alive is off by default; only the exact value "true" enables it', () => {
    process.env = { NODE_ENV: 'test' } as NodeJS.ProcessEnv;
    expect(loadConfiguration().SHOPIFY_CREDENTIAL_KEEPALIVE_ENABLED).toBe('false');
    process.env = { NODE_ENV: 'test', SHOPIFY_CREDENTIAL_KEEPALIVE_ENABLED: 'true' } as NodeJS.ProcessEnv;
    expect(loadConfiguration().SHOPIFY_CREDENTIAL_KEEPALIVE_ENABLED).toBe('true');
    for (const value of ['1', 'TRUE', 'yes', '']) {
      process.env = { NODE_ENV: 'test', SHOPIFY_CREDENTIAL_KEEPALIVE_ENABLED: value } as NodeJS.ProcessEnv;
      expect(() => loadConfiguration()).toThrow(/Invalid environment configuration/);
    }
  });

  it('BYOK is off unless BRAYN_BYOK_ENABLED is exactly true', () => {
    process.env = { ...originalEnv, NODE_ENV: 'test' } as NodeJS.ProcessEnv;
    expect(loadConfiguration().BRAYN_BYOK_ENABLED).toBe('false');

    process.env = { ...originalEnv, NODE_ENV: 'test', BRAYN_BYOK_ENABLED: 'yes' } as NodeJS.ProcessEnv;
    expect(() => loadConfiguration()).toThrow(/Invalid environment configuration/);
  });

  it('refuses OPENAI_CUSTOM_HEADERS while BYOK is on (it could override workspace keys)', () => {
    const headers = 'Authorization: Bearer sk-platform';
    process.env = { ...originalEnv, NODE_ENV: 'test', BRAYN_BYOK_ENABLED: 'true', OPENAI_CUSTOM_HEADERS: headers } as NodeJS.ProcessEnv;
    expect(() => loadConfiguration()).toThrow(/OPENAI_CUSTOM_HEADERS must not be set/);

    process.env = { ...originalEnv, NODE_ENV: 'test', BRAYN_BYOK_ENABLED: 'false', OPENAI_CUSTOM_HEADERS: headers } as NodeJS.ProcessEnv;
    expect(loadConfiguration().BRAYN_BYOK_ENABLED).toBe('false');
  });

  it('rejects an empty OPENAI_API_KEY rather than treating it as unset', () => {
    process.env = { ...originalEnv, NODE_ENV: 'test', OPENAI_API_KEY: '' } as NodeJS.ProcessEnv;

    expect(() => loadConfiguration()).toThrow(/Invalid environment configuration/);
  });

  it('accepts a configured OPENAI_API_KEY and AI_MODEL override', () => {
    process.env = { ...originalEnv, NODE_ENV: 'test', OPENAI_API_KEY: 'sk-test-placeholder', AI_MODEL: 'gpt-5.6-luna-mini' } as NodeJS.ProcessEnv;

    const config = loadConfiguration();

    expect(config.OPENAI_API_KEY).toBe('sk-test-placeholder');
    expect(config.AI_MODEL).toBe('gpt-5.6-luna-mini');
  });

  it('throws on a malformed defined variable', () => {
    process.env = {
      ...originalEnv,
      DATABASE_URL: 'not-a-url',
    } as NodeJS.ProcessEnv;

    expect(() => loadConfiguration()).toThrow(/Invalid environment configuration/);
  });
});
