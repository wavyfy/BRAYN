import { randomUUID } from 'node:crypto';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../app.module';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import { DatabaseService } from '../../database/database.service';
import { integrationWebhookEvents } from '../../database/schema/integration-webhook-events';
import { integrations } from '../../database/schema/integrations';
import { workspaces } from '../../database/schema/workspaces';
import { WEBHOOK_MAX_IDLE_MS, WebhookEventProcessorService } from './webhook-event-processor.service';

// Rows carry a null payload, so processing only claims and completes them: no commerce services needed.
describe('Adaptive webhook recovery sweep (real DB)', { timeout: 30_000 }, () => {
  let moduleRef: TestingModule;
  let db: DatabaseService;
  let workspaceId: string;
  let integrationId: string;
  const started: WebhookEventProcessorService[] = [];

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    db = moduleRef.get(DatabaseService);
    const [ws] = await db.client.insert(workspaces).values({ name: 'Polling' }).returning();
    workspaceId = ws!.id;
    const [integration] = await db.client.insert(integrations).values({ workspaceId, provider: 'shopify', status: 'connected' }).returning();
    integrationId = integration!.id;
  });

  afterEach(async () => {
    started.splice(0).forEach((p) => p.onModuleDestroy());
    await db.client.delete(integrationWebhookEvents).where(eq(integrationWebhookEvents.workspaceId, workspaceId));
  });

  afterAll(async () => {
    await db.client.delete(integrations).where(eq(integrations.workspaceId, workspaceId));
    await db.client.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await moduleRef.close();
  });

  /** A separate "instance": its own timers, the same database. */
  function instance() {
    const none = undefined as never;
    const p = new WebhookEventProcessorService(db, none, none, none, none, none, moduleRef.get(StructuredLoggerService), none, none);
    started.push(p);
    return p;
  }

  async function row(values: Partial<typeof integrationWebhookEvents.$inferInsert>) {
    const [r] = await db.client
      .insert(integrationWebhookEvents)
      .values({ workspaceId, integrationId, externalEventId: randomUUID(), eventType: 'test', status: 'pending', payload: null, ...values })
      .returning();
    return r!.id;
  }

  const read = async (id: string) => (await db.client.select().from(integrationWebhookEvents).where(eq(integrationWebhookEvents.id, id)))[0]!;
  const inMs = (ms: number) => new Date(Date.now() + ms);
  const processed = (id: string) => vi.waitFor(async () => expect((await read(id)).status).toBe('processed'), { timeout: 10_000, interval: 100 });

  it('reports the earliest pending retry or lease expiry, and null when idle', async () => {
    const p = instance();
    expect(await p.msUntilNextDue({ workspaceId })).toBeNull();
    await row({ nextAttemptAt: inMs(120_000) });
    await row({ status: 'processing', claimToken: randomUUID(), lockedUntil: inMs(60_000) });
    await row({ status: 'dead_letter', nextAttemptAt: inMs(-60_000) });
    const ms = (await p.msUntilNextDue({ workspaceId }))!;
    expect(ms).toBeGreaterThan(50_000);
    expect(ms).toBeLessThan(70_000);
  });

  it('after a restart, processes due work at once and a delayed retry when it falls due, not before', async () => {
    const due = await row({ nextAttemptAt: inMs(-1_000) });
    const later = await row({ nextAttemptAt: inMs(3_000) });
    instance().startPolling({ workspaceId });
    await processed(due);
    expect((await read(later)).status).toBe('pending');
    await processed(later);
  });

  it('fails over: another instance takes an abandoned claim once its lease expires', async () => {
    const abandoned = await row({ status: 'processing', claimToken: randomUUID(), lockedUntil: inMs(2_000), retryCount: 1 });
    instance().startPolling({ workspaceId });
    await processed(abandoned);
    expect((await read(abandoned)).retryCount).toBe(2);
  });

  it('two instances sweeping together process each row exactly once', async () => {
    const ids = await Promise.all(Array.from({ length: 8 }, () => row({ nextAttemptAt: inMs(-1_000) })));
    instance().startPolling({ workspaceId });
    instance().startPolling({ workspaceId });
    for (const id of ids) await processed(id);
    for (const id of ids) expect((await read(id)).retryCount).toBe(1);
  });

  it('sleeps until the idle cap when nothing is scheduled, and a scheduled retry brings the sweep forward', async () => {
    const p = instance();
    const sweep = vi.spyOn(p, 'processDue');
    const delays = vi.spyOn(globalThis, 'setTimeout');
    p.startPolling({ workspaceId });
    await vi.waitFor(() => expect(delays.mock.calls.some(([, ms]) => ms === WEBHOOK_MAX_IDLE_MS)).toBe(true), { timeout: 10_000 });
    expect(sweep).toHaveBeenCalledTimes(1);
    p['wakeWithin'](30_000);
    expect(delays.mock.calls.at(-1)![1]).toBe(30_000);
    p['wakeWithin'](90_000);
    expect(delays.mock.calls.at(-1)![1]).toBe(30_000);
    delays.mockRestore();
  });
});
