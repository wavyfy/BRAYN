import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { ConfigService } from '@nestjs/config';
import { AppModule } from '../../app.module';
import { RedisService } from '../../common/rate-limit/redis.service';
import { ProcessingMonitorService } from './processing-monitor.service';

const SECRET = 'processing-monitor-spec-secret-0123456789';
/** Set only for this spec and put back afterwards. The rate-limit guard does nothing without BRAYN_ENV. */
const SPEC_ENV = { BRAYN_MONITOR_SECRET: SECRET, BRAYN_ENV: 'development' };

/**
 * The two processing monitor routes over HTTP, with the app's real global guards and error filter. Only the counting
 * service and the rate limiter's counter store are replaced, so statuses, bodies, authentication and the real
 * rate-limit decisions are what an external uptime monitor would see. No Upstash is configured or contacted.
 */
describe('processing monitor routes (real app)', { timeout: 60_000 }, () => {
  const healthy = {
    deadLetterWebhooks: 0,
    deadLetterWebhooksDisconnected: 0,
    delayedWebhooks: 0,
    incompleteImports: 0,
    incompleteReconciliations: 0,
    stalledImports: 0,
    stalledReconciliations: 0,
  };
  const counts = vi.fn(async () => healthy);
  let app: NestFastifyApplication;
  const savedEnv = Object.fromEntries(Object.keys(SPEC_ENV).map((key) => [key, process.env[key]]));

  // In-memory stand-in for the counter store the guard uses; the guard's own decision logic is the real one.
  const hits = new Map<string, number>();
  let storeDown = false;
  const store = {
    isConfigured: () => true,
    incrementWithExpiry: vi.fn(async (key: string) => {
      if (storeDown) throw new Error('counter store unavailable');
      hits.set(key, (hits.get(key) ?? 0) + 1);
      return hits.get(key)!;
    }),
  };

  beforeAll(async () => {
    Object.assign(process.env, SPEC_ENV);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ProcessingMonitorService)
      .useValue({ counts })
      .overrideProvider(RedisService)
      .useValue(store)
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, 60_000);

  beforeEach(() => {
    counts.mockReset();
    counts.mockResolvedValue(healthy);
    store.incrementWithExpiry.mockClear();
    hits.clear();
    storeDown = false;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app?.close();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const CRITICAL = '/internal/monitor/processing';
  const WARNINGS = '/internal/monitor/processing/warnings';
  // The app's global rate limit applies to these routes (as to the other monitors), so each request has its own address.
  let address = 0;
  const get = (url: string, authorization: string | undefined = `Bearer ${SECRET}`, remoteAddress = `198.51.${Math.floor(++address / 250)}.${address % 250}`) =>
    app.inject({ method: 'GET', url, remoteAddress, headers: authorization ? { authorization } : {} });

  it.each([CRITICAL, WARNINGS])('%s answers 401 without the monitor secret and reads nothing', async (url) => {
    for (const authorization of ['', 'Bearer wrong', SECRET]) {
      expect((await get(url, authorization)).statusCode).toBe(401);
    }
    expect(counts).not.toHaveBeenCalled();
  });

  it('both answer 200 when nothing needs attention, uncached, with counts only', async () => {
    const critical = await get(CRITICAL);
    expect(critical.statusCode).toBe(200);
    expect(critical.headers['cache-control']).toBe('no-store');
    expect(critical.json()).toEqual({ healthy: true, deadLetterWebhooks: 0, deadLetterWebhooksDisconnected: 0 });
    const warnings = await get(WARNINGS);
    expect(warnings.statusCode).toBe(200);
    expect(warnings.headers['cache-control']).toBe('no-store');
    expect(warnings.json()).toEqual({
      healthy: true,
      delayedWebhooks: 0,
      incompleteImports: 0,
      incompleteReconciliations: 0,
      stalledImports: 0,
      stalledReconciliations: 0,
    });
  });

  it('a dead letter turns only the critical route 503; one for a disconnected connection turns neither', async () => {
    counts.mockResolvedValue({ ...healthy, deadLetterWebhooks: 2 });
    const critical = await get(CRITICAL);
    expect(critical.statusCode).toBe(503);
    expect(critical.json()).toEqual({ healthy: false, deadLetterWebhooks: 2, deadLetterWebhooksDisconnected: 0 });
    expect((await get(WARNINGS)).statusCode).toBe(200);

    counts.mockResolvedValue({ ...healthy, deadLetterWebhooksDisconnected: 3 });
    expect((await get(CRITICAL)).statusCode).toBe(200);
  });

  it.each(['delayedWebhooks', 'incompleteImports', 'incompleteReconciliations', 'stalledImports', 'stalledReconciliations'])(
    '%s alone turns only the warning route 503',
    async (field) => {
      counts.mockResolvedValue({ ...healthy, [field]: 1 });
      const warnings = await get(WARNINGS);
      expect(warnings.statusCode).toBe(503);
      expect(warnings.json()).toMatchObject({ healthy: false, [field]: 1 });
      expect((await get(CRITICAL)).statusCode).toBe(200);
    },
  );

  const publicLimit = () => app.get(ConfigService).get<number>('RATE_LIMIT_PUBLIC_MAX')!;
  /** One fixed instant, so every request of a test falls in the same rate-limit window. */
  const freezeWindow = () => vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1, 12, 0, 0));

  it.each([CRITICAL, WARNINGS])('%s allows exactly the public limit per address, then answers 429', async (url) => {
    freezeWindow();
    const outbound = vi.spyOn(globalThis, 'fetch');
    const limit = publicLimit();
    expect(limit).toBeGreaterThan(0);

    const within: number[] = [];
    for (let i = 0; i < limit; i++) within.push((await get(url, `Bearer ${SECRET}`, '203.0.113.10')).statusCode);
    expect(within).toEqual(Array(limit).fill(200));
    expect(counts).toHaveBeenCalledTimes(limit);

    const over = await get(url, `Bearer ${SECRET}`, '203.0.113.10');
    expect(over.statusCode).toBe(429);
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    expect(over.json()).not.toHaveProperty('healthy');
    expect(counts).toHaveBeenCalledTimes(limit); // the refused request read nothing
    // Another address has its own allowance.
    expect((await get(url, `Bearer ${SECRET}`, '203.0.113.11')).statusCode).toBe(200);
    expect(store.incrementWithExpiry.mock.calls.at(-1)![0]).toContain(':public:ip:203.0.113.11:');
    expect(outbound).not.toHaveBeenCalled();
  });

  it('authentication holds within the limit and over it: a wrong secret is never let in', async () => {
    freezeWindow();
    const limit = publicLimit();
    const statuses: number[] = [];
    for (let i = 0; i < limit + 2; i++) statuses.push((await get(CRITICAL, 'Bearer wrong', '203.0.113.20')).statusCode);
    expect(statuses).toEqual([...Array(limit).fill(401), 429, 429]);
    expect(counts).not.toHaveBeenCalled();
  });

  it.each([CRITICAL, WARNINGS])('%s still requires the secret when the rate limit store fails', async (url) => {
    storeDown = true;
    for (const authorization of ['', 'Bearer wrong', SECRET]) {
      expect((await get(url, authorization, '203.0.113.30')).statusCode).toBe(401);
    }
    expect(counts).not.toHaveBeenCalled();
    // The guard fails open on the limit only: an authenticated check still answers.
    expect((await get(url, `Bearer ${SECRET}`, '203.0.113.30')).statusCode).toBe(200);
    expect(store.incrementWithExpiry).toHaveBeenCalledTimes(4);
  });

  it.each([CRITICAL, WARNINGS])('%s is never healthy when its own query fails, and leaks nothing about why', async (url) => {
    counts.mockRejectedValue(Object.assign(new Error('connection to host db.internal refused'), { code: '08006' }));
    const response = await get(url);
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('db.internal');
    expect(response.json()).not.toHaveProperty('healthy');
  });
});
