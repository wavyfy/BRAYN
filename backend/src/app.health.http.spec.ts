import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module';
import { applyGlobalPrefix } from './common/http/global-prefix';
import { ErasureLedgerGateState } from './domains/erasure-ledger/erasure-ledger-gate.state';

/**
 * Liveness and recovery readiness over real HTTP (doc 33): the full application graph (auth, rate limit, restore gate
 * guards, exception filter) and main.ts's route prefixing. Unauthenticated, unprefixed, and reachable while closed.
 */
describe('GET /health and GET /health/ready over HTTP', () => {
  let app: NestFastifyApplication;
  let gate: ErasureLedgerGateState;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    applyGlobalPrefix(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    gate = app.get(ErasureLedgerGateState);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
  });

  it('while recovery is not reconciled: /health/ready answers 503 without the reason, /health stays 200, business routes 503', async () => {
    gate.set('closed', 'database restore detected; replaying the erasure ledger');

    const ready = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(ready.statusCode).toBe(503);
    expect(ready.body).not.toContain('restore detected');

    const live = await app.inject({ method: 'GET', url: '/health' });
    expect(live.statusCode).toBe(200);
    expect(live.json()).toMatchObject({ status: expect.any(String), checks: { recovery: 'not_ready' } });
    expect(live.body).not.toContain('restore detected');

    // Any other route stays refused (authentication or the restore gate, whichever global guard runs first).
    const business = await app.inject({ method: 'GET', url: '/api/v1/workspaces/11111111-1111-4111-8111-111111111111' });
    expect([401, 503]).toContain(business.statusCode);
  });

  it('once reconciled: /health/ready answers 200 ready', async () => {
    gate.set('open', 'reconciled with the erasure ledger');
    const ready = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: 'ready', checks: { recovery: 'ready' } });
  });

  it('is unprefixed only: /api/v1/health/ready does not exist', async () => {
    gate.set('open', 'reconciled with the erasure ledger');
    expect((await app.inject({ method: 'GET', url: '/api/v1/health/ready' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/v1/health' })).statusCode).toBe(404);
  });
});
