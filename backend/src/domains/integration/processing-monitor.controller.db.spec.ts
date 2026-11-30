import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from '../../app.module';
import { ProcessingMonitorService } from './processing-monitor.service';

const SECRET = 'processing-monitor-spec-secret-0123456789';
process.env.BRAYN_MONITOR_SECRET = SECRET;

/**
 * The two processing monitor routes over HTTP, with the app's real global guards and error filter. Only the counting
 * service is replaced, so statuses, bodies and authentication are what an external uptime monitor would see.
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

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ProcessingMonitorService)
      .useValue({ counts })
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, 60_000);

  beforeEach(() => {
    counts.mockReset();
    counts.mockResolvedValue(healthy);
  });

  afterAll(async () => {
    await app?.close();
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

  it('keeps the global rate limit on these routes', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 200 && !statuses.includes(429); i++) statuses.push((await get(CRITICAL, 'Bearer wrong', '203.0.113.200')).statusCode);
    expect(statuses).toContain(429);
    expect(counts).not.toHaveBeenCalled();
  });

  it.each([CRITICAL, WARNINGS])('%s is never healthy when its own query fails, and leaks nothing about why', async (url) => {
    counts.mockRejectedValue(Object.assign(new Error('connection to host db.internal refused'), { code: '08006' }));
    const response = await get(url);
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('db.internal');
    expect(response.json()).not.toHaveProperty('healthy');
  });
});
