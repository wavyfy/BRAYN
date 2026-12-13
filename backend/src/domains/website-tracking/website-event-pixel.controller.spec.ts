import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebsiteEventController } from './website-event.controller';
import { WebsiteEventIngestService, type WebsiteEventIngestResult } from './website-event-ingest.service';
import { AuthGuard } from '../../common/auth/auth.guard';
import { AllExceptionsFilter } from '../../common/errors/all-exceptions.filter';
import { corsOptions } from '../../common/http/fastify-adapter-options';
import { registerHttpLogging } from '../../common/logging/http-logging.hook';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import { UnauthenticatedError } from '../../common/errors/app-error';

const TOKEN = 'secret-looking-pixel-token-0123456789';

/** The pixel route with the PRODUCTION CORS configuration and logging hook (not just the controller in isolation). */
describe('Shopify pixel route (HTTP)', () => {
  let app: NestFastifyApplication;
  const logged: string[] = [];
  const ingestPixel = vi.fn(async (): Promise<WebsiteEventIngestResult> => ({ status: 'accepted' }));
  const event = { visitorId: 'v_1', sessionId: 's_1', eventId: 'e_1', eventType: 'page_view', payload: { url: 'https://shop.test/' } };
  const post = (payload: unknown, headers: Record<string, string> = { 'content-type': 'text/plain' }, url = '/workspaces/ws_1/website-events/pixel') =>
    app.inject({ method: 'POST', url, headers, payload: typeof payload === 'string' ? payload : JSON.stringify(payload) });

  beforeAll(async () => {
    process.env.CLERK_SECRET_KEY = 'test-secret';
    const logger = new StructuredLoggerService();
    vi.spyOn(logger, 'event').mockImplementation(((...args: unknown[]) => void logged.push(JSON.stringify(args))) as never);
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true })],
      controllers: [WebsiteEventController],
      providers: [
        { provide: WebsiteEventIngestService, useValue: { ingest: vi.fn(), ingestPixel } },
        { provide: APP_GUARD, useClass: AuthGuard },
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.enableCors(corsOptions('https://app.brayn.test'));
    app.useGlobalFilters(new AllExceptionsFilter(logger));
    registerHttpLogging(app.getHttpAdapter().getInstance(), logger);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(async () => {
    delete process.env.CLERK_SECRET_KEY;
    await app.close();
  });
  beforeEach(() => {
    ingestPixel.mockClear();
    logged.length = 0;
  });

  it('takes the token from the body, strips it from the event and passes the client IP', async () => {
    const res = await post({ ...event, token: TOKEN });
    expect(res.statusCode).toBe(200);
    expect(ingestPixel).toHaveBeenCalledWith('ws_1', event, { pixelToken: TOKEN, ip: expect.any(String) });
  });

  it('ignores a token in the URL — only the body token authenticates', async () => {
    await post(event, undefined, `/workspaces/ws_1/website-events/pixel?token=${TOKEN}`);
    expect(ingestPixel).toHaveBeenCalledWith('ws_1', event, expect.objectContaining({ pixelToken: null }));
  });

  it('answers a sandboxed (opaque-origin) pixel with a readable response: ACAO *, no credentials, no caching', async () => {
    const res = await app.inject({
      method: 'POST', url: '/workspaces/ws_1/website-events/pixel', headers: { 'content-type': 'text/plain', origin: 'null' },
      payload: JSON.stringify({ ...event, token: TOKEN }),
    });
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('is a CORS-simple request: text/plain needs no preflight, so the dashboard-only CORS policy never has to open up', async () => {
    // The dashboard CORS policy would answer a preflight with the dashboard origin only — which is exactly why the pixel must never need one.
    const preflight = await app.inject({ method: 'OPTIONS', url: '/workspaces/ws_1/website-events/pixel', headers: { origin: 'null', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
    expect(preflight.headers['access-control-allow-origin']).not.toBe('*');
  });

  it('rejects an oversized body, a non-object body and malformed JSON before authentication', async () => {
    expect((await post(JSON.stringify({ ...event, token: TOKEN, payload: { pad: 'x'.repeat(9000) } }))).statusCode).toBe(400);
    expect((await post('[1,2]')).statusCode).toBe(400);
    expect((await post('{nope')).statusCode).toBe(400);
    expect(ingestPixel).not.toHaveBeenCalled();
  });

  it('rejects unknown event types, bad ids, a malformed timestamp and an over-4KB payload', async () => {
    const bad = [
      { ...event, eventType: 'identity_resolved' },
      { ...event, eventId: 'has spaces!' },
      { ...event, occurredAt: 'not-a-date' },
      { ...event, payload: { blob: 'y'.repeat(5000) } },
    ];
    for (const body of bad) expect((await post({ ...body, token: TOKEN })).statusCode).toBe(400);
    expect(ingestPixel).not.toHaveBeenCalled();
  });

  it('rejects an oversized JSON-object body too (application/json is capped like text/plain)', async () => {
    const res = await post({ ...event, token: TOKEN, payload: { pad: 'x'.repeat(9000) } }, { 'content-type': 'application/json' });
    expect(res.statusCode).toBe(400);
    expect(ingestPixel).not.toHaveBeenCalled();
  });

  it('clock skew: an occurredAt outside the window is dropped (server time is used) instead of losing the event; in-window values are kept', async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const ancient = '2001-01-01T00:00:00.000Z';
    for (const occurredAt of [future, ancient]) {
      ingestPixel.mockClear();
      expect((await post({ ...event, occurredAt, token: TOKEN })).statusCode).toBe(200);
      expect(ingestPixel).toHaveBeenCalledWith('ws_1', event, expect.anything());
    }
    ingestPixel.mockClear();
    const slightlyAhead = new Date(Date.now() + 60_000).toISOString(); // within the 5-minute tolerance
    await post({ ...event, occurredAt: slightlyAhead, token: TOKEN });
    expect(ingestPixel).toHaveBeenCalledWith('ws_1', { ...event, occurredAt: slightlyAhead }, expect.anything());
  });

  it('never leaks the token: not in the response body, not in the 401 body, not in any log line', async () => {
    ingestPixel.mockRejectedValueOnce(new UnauthenticatedError('Missing or invalid pixel token.'));
    const denied = await post({ ...event, token: TOKEN });
    expect(denied.statusCode).toBe(401);
    expect(denied.body).not.toContain(TOKEN);
    await post({ ...event, eventType: 'nope', token: TOKEN }); // validation failure path
    expect((await post({ ...event, token: TOKEN })).body).not.toContain(TOKEN);
    expect(logged.join('\n')).not.toContain(TOKEN);
  });
});
