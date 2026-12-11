import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, sql } from 'drizzle-orm';
import { AiUsageLimitError } from '../../common/errors/app-error';
import { DatabaseService } from '../../database/database.service';
import { workspaceAiUsageDaily } from '../../database/schema/workspace-ai-credentials';
import type { Env } from '../../config/env.schema';

function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Per-workspace bounds on AI use of the merchant's own key: concurrent requests (this API instance) and requests
 * per UTC day (shared, in PostgreSQL, so every instance enforces one daily budget).
 */
@Injectable()
export class WorkspaceAiUsageService {
  private readonly inFlight = new Map<string, number>();

  constructor(
    private readonly database: DatabaseService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * Reserves one request slot or throws AiUsageLimitError. Returns the release function; call it exactly once.
   * shortcut: concurrency is per API instance, not global; move to Redis if several instances serve one workspace heavily.
   */
  async acquire(workspaceId: string): Promise<() => void> {
    const maxConcurrency = this.config.get('AI_WORKSPACE_MAX_CONCURRENCY', { infer: true });
    const running = this.inFlight.get(workspaceId) ?? 0;
    if (running >= maxConcurrency) {
      throw new AiUsageLimitError('Too many AI requests are running for this workspace. Try again in a moment.');
    }
    this.inFlight.set(workspaceId, running + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const left = (this.inFlight.get(workspaceId) ?? 1) - 1;
      if (left <= 0) this.inFlight.delete(workspaceId);
      else this.inFlight.set(workspaceId, left);
    };

    try {
      const limit = this.config.get('AI_WORKSPACE_DAILY_REQUEST_LIMIT', { infer: true });
      // Atomic: the increment only happens while under the limit, so concurrent requests cannot overshoot it.
      const counted = await this.database.client
        .insert(workspaceAiUsageDaily)
        .values({ workspaceId, day: utcDay(), requests: 1 })
        .onConflictDoUpdate({
          target: [workspaceAiUsageDaily.workspaceId, workspaceAiUsageDaily.day],
          set: { requests: sql`${workspaceAiUsageDaily.requests} + 1`, updatedAt: new Date() },
          setWhere: sql`${workspaceAiUsageDaily.requests} < ${limit}`,
        })
        .returning({ requests: workspaceAiUsageDaily.requests });
      if (counted.length === 0) {
        throw new AiUsageLimitError('This workspace has reached its daily AI request limit. It resets at 00:00 UTC.');
      }
    } catch (error) {
      release();
      throw error;
    }
    return release;
  }

  async recordTokens(workspaceId: string, inputTokens: number, outputTokens: number): Promise<void> {
    await this.database.client
      .update(workspaceAiUsageDaily)
      .set({
        inputTokens: sql`${workspaceAiUsageDaily.inputTokens} + ${inputTokens}`,
        outputTokens: sql`${workspaceAiUsageDaily.outputTokens} + ${outputTokens}`,
      })
      .where(and(eq(workspaceAiUsageDaily.workspaceId, workspaceId), eq(workspaceAiUsageDaily.day, utcDay())));
  }

  async today(workspaceId: string) {
    const [row] = await this.database.client
      .select()
      .from(workspaceAiUsageDaily)
      .where(and(eq(workspaceAiUsageDaily.workspaceId, workspaceId), eq(workspaceAiUsageDaily.day, utcDay())))
      .limit(1);
    return {
      day: utcDay(),
      requests: row?.requests ?? 0,
      inputTokens: row?.inputTokens ?? 0,
      outputTokens: row?.outputTokens ?? 0,
      dailyRequestLimit: this.config.get('AI_WORKSPACE_DAILY_REQUEST_LIMIT', { infer: true }),
    };
  }
}
