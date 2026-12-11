import { describe, expect, it, vi } from 'vitest';
import { AppController } from './app.controller';
import type { DatabaseService } from './database/database.service';
import { ServiceUnavailableError } from './common/errors/app-error';
import { ErasureLedgerGateState } from './domains/erasure-ledger/erasure-ledger-gate.state';

const openGate = () => {
  const gate = new ErasureLedgerGateState(true);
  gate.set('open');
  return gate;
};

function makeDatabaseStub(overrides: Partial<DatabaseService>): DatabaseService {
  return {
    isConfigured: vi.fn(() => false),
    ping: vi.fn(),
    ...overrides,
  } as unknown as DatabaseService;
}

describe('AppController#health', () => {
  it('reports not_configured and overall ok when the database has no URL', async () => {
    const controller = new AppController(makeDatabaseStub({ isConfigured: vi.fn(() => false) }), openGate());

    const result = await controller.health();

    expect(result.status).toBe('ok');
    expect(result.checks.database).toBe('not_configured');
  });

  it('reports ok when the database is configured and reachable', async () => {
    const controller = new AppController(
      makeDatabaseStub({
        isConfigured: vi.fn(() => true),
        ping: vi.fn(async () => {}),
      }),
      openGate(),
    );

    const result = await controller.health();

    expect(result.status).toBe('ok');
    expect(result.checks.database).toBe('ok');
  });

  it('reports degraded when the database is configured but unreachable', async () => {
    const controller = new AppController(
      makeDatabaseStub({
        isConfigured: vi.fn(() => true),
        ping: vi.fn(async () => {
          throw new Error('connection refused');
        }),
      }),
      openGate(),
    );

    const result = await controller.health();

    expect(result.status).toBe('degraded');
    expect(result.checks.database).toBe('error');
  });
});

describe('AppController recovery readiness (doc 33)', () => {
  const reachable = () => makeDatabaseStub({ isConfigured: vi.fn(() => true), ping: vi.fn(async () => {}) });

  it('keeps liveness 200/ok while recovery is not ready, and reports not_ready without the reason', async () => {
    const gate = new ErasureLedgerGateState(true);
    gate.set('closed', 'restore-safe recovery is not configured');
    const controller = new AppController(reachable(), gate);

    const health = await controller.health();
    expect(health.status).toBe('ok');
    expect(health.checks.recovery).toBe('not_ready');
    expect(JSON.stringify(health)).not.toContain('not configured');
    expect(() => controller.ready()).toThrow(ServiceUnavailableError);
  });

  it('is not ready in production while recovery is disabled (never set up or not yet started)', () => {
    const controller = new AppController(reachable(), new ErasureLedgerGateState(true));
    expect(() => controller.ready()).toThrow(ServiceUnavailableError);
  });

  it('is ready once reconciled; outside production a disabled ledger reports disabled', async () => {
    expect(new AppController(reachable(), openGate()).ready()).toEqual({ status: 'ready', checks: { recovery: 'ready' } });
    const dev = new AppController(reachable(), new ErasureLedgerGateState(false));
    expect(dev.ready()).toEqual({ status: 'ready', checks: { recovery: 'disabled' } });
    expect((await dev.health()).checks.recovery).toBe('disabled');
  });
});
