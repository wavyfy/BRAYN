import { EventEmitter } from 'node:events';
import { Pool } from 'pg';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseService } from './database.service';

/**
 * ignoreEnvFile is required here: ConfigModule.forRoot() reloads
 * backend/.env by default, which would silently repopulate
 * DATABASE_URL after a test deletes it from process.env — making these
 * "not configured" tests actually hit the real database whenever a real
 * .env is present (as it is from Step 5 onward).
 */
async function buildService(ignoreEnvFile: boolean): Promise<DatabaseService> {
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile })],
    providers: [DatabaseService],
  }).compile();

  return moduleRef.get(DatabaseService);
}

describe('DatabaseService — not configured', () => {
  const originalUrl = process.env.DATABASE_URL;

  beforeEach(() => {
    delete process.env.DATABASE_URL;
  });

  afterEach(() => {
    process.env.DATABASE_URL = originalUrl;
  });

  it('reports isConfigured() as false', async () => {
    const service = await buildService(true);
    expect(service.isConfigured()).toBe(false);
  });

  it('fails closed on ping() rather than silently no-op-ing', async () => {
    const service = await buildService(true);
    await expect(service.ping()).rejects.toThrow('Database is not configured.');
  });

  it('fails closed on client access', async () => {
    const service = await buildService(true);
    expect(() => service.client).toThrow('Database is not configured.');
  });

  it('fails closed on transaction()', async () => {
    const service = await buildService(true);
    await expect(service.transaction(async (tx) => tx)).rejects.toThrow(
      'Database is not configured.',
    );
  });
});

describe('DatabaseService — configured', () => {
  const originalUrl = process.env.DATABASE_URL;

  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/brayn_test';
  });

  afterEach(() => {
    process.env.DATABASE_URL = originalUrl;
  });

  it('reports isConfigured() as true', async () => {
    const service = await buildService(true);
    expect(service.isConfigured()).toBe(true);
  });

  it('bounds the wait for a pool connection so an exhausted pool fails fast', async () => {
    const service = await buildService(true);
    const { pool } = (service as unknown as { connect(): { pool: { options: { connectionTimeoutMillis?: number } } } }).connect();
    expect(pool.options.connectionTimeoutMillis).toBe(5000);
    await (service as unknown as { onModuleDestroy(): Promise<void> }).onModuleDestroy();
  });
});

describe('DatabaseService.transaction — pool client release', () => {
  /** A fake pool client: `failOn` makes the first query whose text starts with it reject. */
  function withFakePool(failOn?: string, failWith: Error = new Error('connection terminated')) {
    const release = vi.fn();
    const queries: string[] = [];
    const client = Object.assign(new EventEmitter(), {
      release,
      query: vi.fn(async (query: { text?: string } | string) => {
        const text = typeof query === 'string' ? query : (query.text ?? '');
        queries.push(text);
        if (failOn && text.startsWith(failOn)) throw failWith;
        return { rows: [], rowCount: 0, fields: [] };
      }),
    });
    return { client, release, queries };
  }

  async function serviceWith(client: unknown): Promise<DatabaseService> {
    const service = await buildService(true);
    // connect() only creates a real pool when pool/db are unset; inject fakes so no database is touched.
    Object.assign(service, { pool: { connect: async () => client }, db: {} });
    return service;
  }

  it('destroys the client when begin fails, instead of leaking it', async () => {
    const { client, release } = withFakePool('begin');
    const service = await serviceWith(client);
    await expect(service.transaction(async () => 'never')).rejects.toThrow('connection terminated');
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(true);
  });

  it('returns a healthy client to the pool when the callback throws, and surfaces the callback error', async () => {
    const { client, release, queries } = withFakePool();
    const service = await serviceWith(client);
    await expect(
      service.transaction(async () => {
        throw new Error('business rule');
      }),
    ).rejects.toThrow('business rule');
    expect(queries.some((text) => text.startsWith('rollback'))).toBe(true);
    expect(release).toHaveBeenCalledWith(false);
  });

  it('destroys the client when rollback itself fails', async () => {
    const { client, release } = withFakePool('rollback');
    const service = await serviceWith(client);
    await expect(
      service.transaction(async () => {
        throw new Error('business rule');
      }),
    ).rejects.toThrow();
    expect(release).toHaveBeenCalledWith(true);
  });

  it('pool exhaustion: a waiting transaction fails fast with a connect timeout instead of hanging, and the pool recovers', async () => {
    class FakeClient extends EventEmitter {
      connect(callback?: (error?: Error) => void) {
        if (callback) return callback();
        return Promise.resolve();
      }
      async query() {
        return { rows: [], rowCount: 0, fields: [] };
      }
      end(callback?: () => void) {
        callback?.();
        return Promise.resolve();
      }
    }
    const pool = new Pool({ max: 1, connectionTimeoutMillis: 50, Client: FakeClient as never });
    const service = await buildService(true);
    Object.assign(service, { pool, db: {} });

    const held = await pool.connect(); // the only connection is busy
    const started = Date.now();
    await expect(service.transaction(async () => 'never')).rejects.toThrow(/timeout exceeded when trying to connect/);
    expect(Date.now() - started).toBeLessThan(2000);

    held.release();
    await expect(service.transaction(async () => 'ok')).resolves.toBe('ok');
    await pool.end();
  });

  it('survives an error event on the checked-out client and destroys it', async () => {
    const { client, release } = withFakePool();
    const service = await serviceWith(client);
    await expect(
      service.transaction(async () => {
        client.emit('error', new Error('server closed the connection'));
        return 'done';
      }),
    ).resolves.toBe('done');
    expect(release).toHaveBeenCalledWith(true);
    expect(client.listenerCount('error')).toBe(0);
  });

  it('commits and releases normally on success', async () => {
    const { client, release, queries } = withFakePool();
    const service = await serviceWith(client);
    await expect(service.transaction(async () => 42)).resolves.toBe(42);
    expect(queries.some((text) => text.startsWith('commit'))).toBe(true);
    expect(release).toHaveBeenCalledWith(false);
  });
});
