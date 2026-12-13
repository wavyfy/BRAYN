import { Injectable } from '@nestjs/common';
import { and, eq, inArray, lt, ne, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { DatabaseService } from '../../database/database.service';
import { integrations } from '../../database/schema/integrations';
import { integrationWebhookEvents } from '../../database/schema/integration-webhook-events';
import { integrationImportRuns } from '../../database/schema/integration-import-runs';
import { integrationReconciliationRuns } from '../../database/schema/integration-reconciliation-runs';

/**
 * A delivery unfinished this long after it arrived is delayed. The normal retry schedule (30 s, 1 m, 2 m, 4 m) ends
 * within about 8 minutes, and five abandoned 2-minute claims within about 10, so 15 minutes is outside both.
 */
export const WEBHOOK_DELAYED_AFTER_MS = 15 * 60_000;
/**
 * A running import or reconciliation updates its row after every provider page. 30 minutes without that is twice the
 * daily run's stale lease and well beyond one page's provider request and retried writes. Page times are not measured.
 */
export const RUN_STALLED_AFTER_MS = 30 * 60_000;

export interface ProcessingCounts {
  deadLetterWebhooks: number;
  deadLetterWebhooksDisconnected: number;
  delayedWebhooks: number;
  incompleteImports: number;
  incompleteReconciliations: number;
  stalledImports: number;
  stalledReconciliations: number;
}

/**
 * Read-only counts behind the processing monitors, across all workspaces. Counts only: no id, workspace, shop, payload
 * or error text leaves this service. A failing query throws — it is never reported as zero.
 *
 * Every condition is current state, so it clears when the state changes: a replayed delivery leaves `dead_letter`, a
 * newer finished run replaces the previous result, progress ends a stall, and erasure deletes the rows. Runs and dead
 * letters of a disconnected connection cannot be acted on until it is reconnected: runs are not counted and dead
 * letters are reported separately, without alerting.
 */
@Injectable()
export class ProcessingMonitorService {
  constructor(private readonly database: DatabaseService) {}

  /** `scope.workspaceIds` limits the counts to those workspaces (tests on a shared database); production counts all. */
  async counts(now = new Date(), scope: { workspaceIds?: string[] } = {}): Promise<ProcessingCounts> {
    const within = (column: PgColumn): SQL | undefined => {
      if (!scope.workspaceIds) return undefined;
      return scope.workspaceIds.length > 0 ? inArray(column, scope.workspaceIds) : sql`false`;
    };
    const w = integrationWebhookEvents;

    const [webhooks] = await this.database.client
      .select({
        dead: sql<number>`(count(*) filter (where ${w.status} = 'dead_letter' and ${integrations.status} <> 'disconnected'))::int`,
        deadDisconnected: sql<number>`(count(*) filter (where ${w.status} = 'dead_letter' and ${integrations.status} = 'disconnected'))::int`,
        delayed: sql<number>`(count(*) filter (where ${and(
          inArray(w.status, ['pending', 'processing']),
          lt(w.receivedAt, new Date(now.getTime() - WEBHOOK_DELAYED_AFTER_MS)),
        )}))::int`,
      })
      .from(w)
      .innerJoin(integrations, eq(integrations.id, w.integrationId))
      .where(and(inArray(w.status, ['pending', 'processing', 'dead_letter']), within(w.workspaceId)));

    const stalledBefore = new Date(now.getTime() - RUN_STALLED_AFTER_MS);
    const runCounts = async (runs: typeof integrationImportRuns | typeof integrationReconciliationRuns) => {
      const connected = and(ne(integrations.status, 'disconnected'), within(runs.workspaceId));
      // The newest FINISHED run per connection: older results are history, and a rerun in progress clears nothing.
      const latest = this.database.client
        .selectDistinctOn([runs.integrationId], { status: runs.status })
        .from(runs)
        .innerJoin(integrations, eq(integrations.id, runs.integrationId))
        .where(and(ne(runs.status, 'running'), connected))
        .orderBy(runs.integrationId, sql`${runs.startedAt} desc`)
        .as('latest');
      const [incomplete] = await this.database.client
        .select({ n: sql<number>`count(*)::int` })
        .from(latest)
        .where(inArray(latest.status, ['partial', 'failed']));
      const [stalled] = await this.database.client
        .select({ n: sql<number>`count(*)::int` })
        .from(runs)
        .innerJoin(integrations, eq(integrations.id, runs.integrationId))
        .where(and(eq(runs.status, 'running'), lt(runs.updatedAt, stalledBefore), connected));
      return { incomplete: incomplete!.n, stalled: stalled!.n };
    };

    const imports = await runCounts(integrationImportRuns);
    const reconciliations = await runCounts(integrationReconciliationRuns);

    return {
      deadLetterWebhooks: webhooks!.dead,
      deadLetterWebhooksDisconnected: webhooks!.deadDisconnected,
      delayedWebhooks: webhooks!.delayed,
      incompleteImports: imports.incomplete,
      incompleteReconciliations: reconciliations.incomplete,
      stalledImports: imports.stalled,
      stalledReconciliations: reconciliations.stalled,
    };
  }
}
