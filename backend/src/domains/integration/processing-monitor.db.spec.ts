import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import type { ConfigService } from '@nestjs/config';
import { DatabaseService } from '../../database/database.service';
import { workspaces } from '../../database/schema/workspaces';
import { integrations } from '../../database/schema/integrations';
import { integrationWebhookEvents } from '../../database/schema/integration-webhook-events';
import { integrationImportRuns } from '../../database/schema/integration-import-runs';
import { integrationReconciliationRuns } from '../../database/schema/integration-reconciliation-runs';
import { ProcessingMonitorService } from './processing-monitor.service';
import { ImportRunService } from './import-run.service';
import { ReconciliationRunService } from './reconciliation-run.service';
import { WebhookIngestService } from './webhook-ingest.service';

/**
 * What the processing monitors count, on real Postgres. The dev database is shared, so every call is scoped to the
 * workspaces this spec created (production calls are unscoped). No AppModule: nothing here may start processing.
 */
describe('processing monitor counts (real DB)', { timeout: 60_000 }, () => {
  const database = new DatabaseService({ get: () => process.env.DATABASE_URL } as unknown as ConfigService<never, true>);
  const monitor = new ProcessingMonitorService(database);
  const workspaceIds: string[] = [];

  afterAll(async () => {
    if (workspaceIds.length > 0) {
      for (const table of [integrationWebhookEvents, integrationImportRuns, integrationReconciliationRuns, integrations]) {
        await database.client.delete(table).where(inArray(table.workspaceId, workspaceIds));
      }
      await database.client.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
    }
    await database.onModuleDestroy();
  });

  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  const nothing = {
    deadLetterWebhooks: 0,
    deadLetterWebhooksDisconnected: 0,
    delayedWebhooks: 0,
    incompleteImports: 0,
    incompleteReconciliations: 0,
    stalledImports: 0,
    stalledReconciliations: 0,
  };

  async function connection(status: 'connected' | 'disconnected' = 'connected') {
    const workspaceId = randomUUID();
    const integrationId = randomUUID();
    workspaceIds.push(workspaceId);
    await database.client.insert(workspaces).values({ id: workspaceId, name: 'Processing monitor spec' });
    await database.client.insert(integrations).values({ id: integrationId, workspaceId, provider: 'shopify', status });
    return { workspaceId, integrationId };
  }
  type Connection = Awaited<ReturnType<typeof connection>>;
  const counts = (...of: Connection[]) => monitor.counts(new Date(), { workspaceIds: of.map((c) => c.workspaceId) });

  async function webhook(c: Connection, status: 'pending' | 'processing' | 'processed' | 'dead_letter' | 'quarantined', receivedMinutesAgo = 0) {
    const [row] = await database.client
      .insert(integrationWebhookEvents)
      .values({ ...c, externalEventId: `pm-${randomUUID()}`, eventType: 'customers/create', status, receivedAt: ago(receivedMinutesAgo), payload: {} })
      .returning({ id: integrationWebhookEvents.id });
    return row!.id;
  }
  const setWebhook = (id: string, status: 'processed' | 'pending') =>
    database.client.update(integrationWebhookEvents).set({ status }).where(eq(integrationWebhookEvents.id, id));

  type RunStatus = 'running' | 'succeeded' | 'failed' | 'partial';
  async function importRun(c: Connection, status: RunStatus, startedMinutesAgo: number, progressMinutesAgo = startedMinutesAgo) {
    await database.client.insert(integrationImportRuns).values({ ...c, status, startedAt: ago(startedMinutesAgo), updatedAt: ago(progressMinutesAgo) });
  }
  async function reconciliation(c: Connection, status: RunStatus, startedMinutesAgo: number, progressMinutesAgo = startedMinutesAgo) {
    await database.client
      .insert(integrationReconciliationRuns)
      .values({ ...c, status, triggeredBy: 'manual', startedAt: ago(startedMinutesAgo), updatedAt: ago(progressMinutesAgo) });
  }

  it('reports nothing for healthy work, including old processed and quarantined deliveries and fresh pending ones', async () => {
    const c = await connection();
    await webhook(c, 'processed', 10_000);
    await webhook(c, 'quarantined', 10_000); // alerted by the compliance monitor
    await webhook(c, 'pending', 14);
    await webhook(c, 'processing', 14);
    await importRun(c, 'succeeded', 5_000);
    await reconciliation(c, 'succeeded', 5_000);
    expect(await counts(c)).toEqual(nothing);
  });

  it('counts dead-lettered webhooks until a replay processes them', async () => {
    const c = await connection();
    const id = await webhook(c, 'dead_letter', 1);
    expect(await counts(c)).toEqual({ ...nothing, deadLetterWebhooks: 1 });

    // The merchant replay route puts it back to pending (fresh: not yet delayed) ...
    const replay = new (WebhookIngestService as unknown as new (db: DatabaseService) => WebhookIngestService)(database);
    (replay as unknown as { wake: () => void }).wake = () => undefined;
    await replay.replay(c.workspaceId, id);
    expect(await counts(c)).toEqual(nothing);
    // ... and a failed replay brings it back, while a processed one leaves nothing.
    await setWebhook(id, 'processed');
    expect(await counts(c)).toEqual(nothing);
  });

  it('shows, but does not alert on, dead letters of a disconnected connection, and alerts again once reconnected', async () => {
    const c = await connection('disconnected');
    await webhook(c, 'dead_letter', 60);
    expect(await counts(c)).toEqual({ ...nothing, deadLetterWebhooksDisconnected: 1 });
    await database.client.update(integrations).set({ status: 'connected' }).where(eq(integrations.id, c.integrationId));
    expect(await counts(c)).toEqual({ ...nothing, deadLetterWebhooks: 1 });
  });

  it('counts deliveries still unfinished 15 minutes after arrival, whatever delays them, until processed', async () => {
    const c = await connection();
    // A delivery waiting on a lock stays pending with its next attempt in the future; arrival time is what counts.
    const waiting = await webhook(c, 'pending', 16);
    await database.client.update(integrationWebhookEvents).set({ nextAttemptAt: new Date(Date.now() + 60_000) }).where(eq(integrationWebhookEvents.id, waiting));
    const abandoned = await webhook(c, 'processing', 40);
    expect(await counts(c)).toEqual({ ...nothing, delayedWebhooks: 2 });
    await setWebhook(waiting, 'processed');
    await setWebhook(abandoned, 'processed');
    expect(await counts(c)).toEqual(nothing);
  });

  it('uses the latest finished run: older failures are history, a newer success clears, a running rerun does not', async () => {
    const [history, partial, failed] = [await connection(), await connection(), await connection()];
    await importRun(history, 'failed', 300);
    await importRun(history, 'succeeded', 200);
    await reconciliation(history, 'partial', 300);
    await reconciliation(history, 'succeeded', 200);
    expect(await counts(history)).toEqual(nothing);

    await importRun(partial, 'succeeded', 300);
    await importRun(partial, 'partial', 200);
    await reconciliation(failed, 'failed', 200);
    expect(await counts(history, partial, failed)).toEqual({ ...nothing, incompleteImports: 1, incompleteReconciliations: 1 });

    await importRun(partial, 'running', 1);
    await reconciliation(failed, 'running', 1);
    expect(await counts(partial, failed)).toEqual({ ...nothing, incompleteImports: 1, incompleteReconciliations: 1 });

    // The rerun finishes through the real services.
    const imports = new ImportRunService(database);
    const reconciliations = new ReconciliationRunService(database);
    await imports.completeImportRun((await imports.getLatestImportRun(partial.workspaceId, 'shopify'))!.id);
    await reconciliations.completeReconciliationRun((await reconciliations.getLatestReconciliationRun(failed.workspaceId, 'shopify'))!.id);
    expect(await counts(partial, failed)).toEqual(nothing);
  });

  it('counts running runs with no progress for 30 minutes, and progress clears them', async () => {
    const [stalled, working] = [await connection(), await connection()];
    await importRun(stalled, 'running', 90, 31);
    await reconciliation(stalled, 'running', 31);
    await importRun(working, 'running', 500, 29); // long, but still reporting progress
    await reconciliation(working, 'running', 29);
    expect(await counts(stalled, working)).toEqual({ ...nothing, stalledImports: 1, stalledReconciliations: 1 });

    const imports = new ImportRunService(database);
    const reconciliations = new ReconciliationRunService(database);
    await imports.recordProgress((await imports.getLatestImportRun(stalled.workspaceId, 'shopify'))!.id, { recordsImported: 1 });
    await reconciliations.recordProgress((await reconciliations.getLatestReconciliationRun(stalled.workspaceId, 'shopify'))!.id, { recordsChecked: 1 });
    expect(await counts(stalled, working)).toEqual(nothing);
  });

  it('ignores runs of disconnected connections, which cannot be rerun', async () => {
    const c = await connection('disconnected');
    await importRun(c, 'partial', 100);
    await reconciliation(c, 'running', 100);
    expect(await counts(c)).toEqual(nothing);
  });

  it('adds up across workspaces and returns counts only', async () => {
    const [a, b] = [await connection(), await connection()];
    await webhook(a, 'dead_letter');
    await webhook(b, 'dead_letter');
    const result = await counts(a, b);
    expect(result).toEqual({ ...nothing, deadLetterWebhooks: 2 });
    expect(Object.values(result).every((value) => typeof value === 'number')).toBe(true);
    expect(await counts(a)).toEqual({ ...nothing, deadLetterWebhooks: 1 });
  });

  it('an empty scope counts nothing rather than everything', async () => {
    expect(await monitor.counts(new Date(), { workspaceIds: [] })).toEqual(nothing);
  });
});
