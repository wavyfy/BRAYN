import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { inArray } from 'drizzle-orm';
import type { ConfigService } from '@nestjs/config';
import { DatabaseService } from '../../database/database.service';
import { LockBusyError } from '../../database/lock-wait';
import { workspaces } from '../../database/schema/workspaces';
import { integrations } from '../../database/schema/integrations';
import { integrationImportRuns } from '../../database/schema/integration-import-runs';
import { integrationReconciliationRuns } from '../../database/schema/integration-reconciliation-runs';
import type { DomainEvent } from '../../common/events/domain-event';
import { ImportRunService } from './import-run.service';
import { ImportProcessorService } from './import-processor.service';
import { ReconciliationRunService } from './reconciliation-run.service';
import { ReconciliationProcessorService } from './reconciliation-processor.service';
import type { ProviderAdapter } from './provider-adapter.interface';

/**
 * A run in which any page was given up after its retries must not end as 'succeeded', and must leave the next run free
 * to start. Real run services on the real dev DB; provider pages and commerce writes are fakes.
 */
describe('import and reconciliation final status after a failed page (real DB)', { timeout: 60_000 }, () => {
  const database = new DatabaseService({ get: () => process.env.DATABASE_URL } as unknown as ConfigService<never, true>);
  const importRuns = new ImportRunService(database);
  const reconciliationRuns = new ReconciliationRunService(database);
  const workspaceIds: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    if (workspaceIds.length > 0) {
      await database.client.delete(integrationImportRuns).where(inArray(integrationImportRuns.workspaceId, workspaceIds));
      await database.client.delete(integrationReconciliationRuns).where(inArray(integrationReconciliationRuns.workspaceId, workspaceIds));
      await database.client.delete(integrations).where(inArray(integrations.workspaceId, workspaceIds));
      await database.client.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
    }
    await database.onModuleDestroy();
  });

  async function connection() {
    const workspaceId = randomUUID();
    const integrationId = randomUUID();
    workspaceIds.push(workspaceId);
    await database.client.insert(workspaces).values({ id: workspaceId, name: 'Run failure status spec' });
    await database.client.insert(integrations).values({ id: integrationId, workspaceId, provider: 'shopify', status: 'connected' });
    return { workspaceId, integrationId };
  }

  const at = new Date('2026-01-01T00:00:00Z');
  const item = (externalId: string) => ({ externalId, title: externalId, email: null, phone: null, firstName: null, lastName: null, sourceUpdatedAt: at, sourceCreatedAt: null });
  /** Two pages: cursor undefined → first, then 'p2'. */
  const twoPages = <K extends string>(key: K, first: string, second: string) =>
    vi.fn(async (_credentials: unknown, cursor?: string) => ({ [key]: [item(cursor ? second : first)], nextCursor: cursor ? null : 'p2' }));

  /** Records every write; any write containing an id in `failing` throws as a lock-busy write would. */
  function writer(failing: Set<string>) {
    const calls: string[] = [];
    const write = vi.fn(async (...args: unknown[]) => {
      const ids = (args[args.length - 1] as { externalId: string }[]).map((record) => record.externalId);
      calls.push(ids.join(','));
      if (ids.some((id) => failing.has(id))) throw new LockBusyError('catalog-erasure:shared');
      return ids.length;
    });
    return { calls, write };
  }

  function services(adapter: Partial<Record<keyof ProviderAdapter, unknown>>, failing: Set<string>, unchanged: boolean) {
    const products = writer(failing);
    const collects = writer(failing);
    const existing = vi.fn(async (_ws: string, _provider: string, ids: string[]) => new Map(unchanged ? ids.map((id) => [id, at]) : []));
    return {
      products,
      collects,
      args: [
        { get: () => adapter },
        undefined, // the run service
        { getCredentials: async () => ({ accessToken: 'test' }) },
        { findExistingUpdatedAt: existing, upsertMany: async () => 0 },
        {
          findExistingUpdatedAt: existing,
          upsertMany: async (...a: unknown[]) => ({ productsWritten: await products.write(...a), variantsWritten: 0 }),
        },
        { findExistingUpdatedAt: existing },
        { findExistingUpdatedAt: existing, upsertMany: async () => 0, upsertCollects: (...a: unknown[]) => collects.write(...a) },
        { resolveMany: async () => undefined },
      ] as unknown[],
    };
  }

  const event = (workspaceId: string, integrationId: string, runId: string) =>
    ({ id: randomUUID(), type: 't', version: 1, workspaceId, entityId: integrationId, occurredAt: at.toISOString(), payload: { provider: 'shopify', runId } }) as DomainEvent<{
      provider: 'shopify';
      runId: string;
    }>;

  async function reconcile(adapter: Partial<Record<keyof ProviderAdapter, unknown>>, failing: string[], unchanged: boolean, where?: Awaited<ReturnType<typeof connection>>) {
    const c = where ?? (await connection());
    const s = services(adapter, new Set(failing), unchanged);
    s.args[1] = reconciliationRuns;
    const processor = new (ReconciliationProcessorService as unknown as new (...a: unknown[]) => ReconciliationProcessorService)(...s.args);
    const run = await reconciliationRuns.startReconciliationRun(c.workspaceId, 'shopify', 'manual');
    await processor.handleReconciliationRequested(event(c.workspaceId, c.integrationId, run.id));
    const finished = (await reconciliationRuns.getLatestReconciliationRun(c.workspaceId, 'shopify'))!;
    return { ...s, connection: c, run: finished };
  }

  const warnings = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const loggedPartial = (log: ReturnType<typeof warnings>, runId: string) =>
    log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('finished partial') && line.includes(runId));

  it('reconciliation: a failed page with nothing missing or changed ends partial, keeps the other page, and can be rerun', async () => {
    const adapter = { fetchProducts: twoPages('products', 'good', 'bad') };
    const log = warnings();
    const first = await reconcile(adapter, ['bad'], true);

    expect(first.run).toMatchObject({ status: 'partial', recordsChecked: 2, discrepanciesFound: 0, discrepanciesRepaired: 0 });
    expect(first.run.error).toMatch(/1 page\(s\).*Run reconciliation again/);
    expect(first.run.completedAt).not.toBeNull();
    expect(loggedPartial(log, first.run.id)).toHaveLength(1);
    // The good page was written once; only the failed page was retried.
    expect(first.products.calls).toEqual(['good', 'bad', 'bad', 'bad']);

    const rerun = await reconcile(adapter, [], true, first.connection);
    expect(rerun.run).toMatchObject({ status: 'succeeded', error: null });
    expect(rerun.run.id).not.toBe(first.run.id);
  });

  it('reconciliation: a failed collects page ends partial', async () => {
    const result = await reconcile({ fetchCollects: twoPages('collects', 'good', 'bad') }, ['bad'], true);
    expect(result.run).toMatchObject({ status: 'partial', recordsChecked: 2 });
    expect(result.run.error).toMatch(/1 page\(s\)/);
  });

  it('reconciliation: collects that apply cannot hide an unrepaired page', async () => {
    const result = await reconcile(
      { fetchProducts: twoPages('products', 'bad', 'good'), fetchCollects: twoPages('collects', 'link-1', 'link-2') },
      ['bad'],
      false,
    );
    // Two found, one repaired by products, two more "repaired" by collects: the counters alone would read as success.
    expect(result.run).toMatchObject({ status: 'partial', discrepanciesFound: 2 });
    expect(result.run.discrepanciesRepaired).toBeGreaterThanOrEqual(result.run.discrepanciesFound);
    expect(result.run.error).toMatch(/1 page\(s\)/);
  });

  it('reconciliation: a clean run still ends succeeded with no error', async () => {
    const log = warnings();
    const result = await reconcile({ fetchProducts: twoPages('products', 'a', 'b'), fetchCollects: twoPages('collects', 'l1', 'l2') }, [], false);
    expect(result.run).toMatchObject({ status: 'succeeded', error: null, discrepanciesFound: 2 });
    expect(loggedPartial(log, result.run.id)).toHaveLength(0);
  });

  it('import: a failed page ends partial with its count, is logged, keeps the other page, and a new import can start', async () => {
    const c = await connection();
    const s = services({ fetchProducts: twoPages('products', 'good', 'bad') }, new Set(['bad']), true);
    s.args[1] = importRuns;
    const processor = new (ImportProcessorService as unknown as new (...a: unknown[]) => ImportProcessorService)(...s.args);
    const log = warnings();
    const run = await importRuns.startImportRun(c.workspaceId, 'shopify');
    await processor.handleImportRequested(event(c.workspaceId, c.integrationId, run.id) as never);

    expect(await importRuns.getLatestImportRun(c.workspaceId, 'shopify')).toMatchObject({ status: 'partial', recordsImported: 1, recordsFailed: 1 });
    expect(loggedPartial(log, run.id)).toHaveLength(1);
    expect(s.products.calls).toEqual(['good', 'bad', 'bad', 'bad']);
    await expect(importRuns.startImportRun(c.workspaceId, 'shopify')).resolves.toMatchObject({ status: 'running' });
  });
});
