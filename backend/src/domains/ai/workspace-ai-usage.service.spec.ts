import { describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import { AiUsageLimitError } from '../../common/errors/app-error';
import type { DatabaseService } from '../../database/database.service';
import type { Env } from '../../config/env.schema';
import { WorkspaceAiUsageService } from './workspace-ai-usage.service';

function setup(counted: Array<{ requests: number }> = [{ requests: 1 }]) {
  const returning = vi.fn(async () => counted);
  const chain = { values: () => chain, onConflictDoUpdate: () => chain, returning };
  const database = { client: { insert: () => chain } } as unknown as DatabaseService;
  const env: Partial<Env> = { AI_WORKSPACE_MAX_CONCURRENCY: 2, AI_WORKSPACE_DAILY_REQUEST_LIMIT: 500 };
  const config = { get: (key: keyof Env) => env[key] } as unknown as ConfigService<Env, true>;
  return new WorkspaceAiUsageService(database, config);
}

describe('WorkspaceAiUsageService', () => {
  it('bounds concurrent requests per workspace and frees a slot on release', async () => {
    const usage = setup();
    const r1 = await usage.acquire('ws_a');
    await usage.acquire('ws_a');
    await expect(usage.acquire('ws_a')).rejects.toBeInstanceOf(AiUsageLimitError);
    // Another workspace is unaffected.
    await expect(usage.acquire('ws_b')).resolves.toBeTypeOf('function');
    r1();
    r1(); // releasing twice must not free a second slot
    await usage.acquire('ws_a');
    await expect(usage.acquire('ws_a')).rejects.toBeInstanceOf(AiUsageLimitError);
  });

  it('rejects when the daily counter refuses to increment, and gives the concurrency slot back', async () => {
    const usage = setup([]);
    await expect(usage.acquire('ws_a')).rejects.toThrow(/daily AI request limit/);
    await expect(usage.acquire('ws_a')).rejects.toThrow(/daily AI request limit/);
    await expect(usage.acquire('ws_a')).rejects.toThrow(/daily AI request limit/); // never "too many running"
  });
});
