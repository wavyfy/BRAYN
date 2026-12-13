import { Socket } from 'node:net';
import { ConfigService } from '@nestjs/config';
import { Client, Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseService } from '../database/database.service';
import { assertTestDatabaseUrl, DATABASE_GUARD_MESSAGE, isLoopbackDatabaseHost } from './database-guard';

// The guard is installed by vitest.setup.ts for every spec; these tests exercise that live installation.
const REMOTE = 'postgresql://user:secret-password@ep-example-000000.us-east-2.aws.neon.tech/neondb?sslmode=require';

describe('test database guard (negative)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('refuses a remote host through client.connect() without opening a socket', async () => {
    const socketConnect = vi.spyOn(Socket.prototype, 'connect');
    const client = new Client({ connectionString: REMOTE });

    const error = await client.connect().catch((e: unknown) => e as Error);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(DATABASE_GUARD_MESSAGE);
    expect((error as Error).message).not.toContain('secret-password');
    expect((error as Error).message).not.toContain('neon.tech');
    expect(socketConnect).not.toHaveBeenCalled();
  });

  it('refuses a remote host through the callback form and through a Pool query', async () => {
    const viaCallback = await new Promise<Error | undefined>((resolve) => new Client({ connectionString: REMOTE }).connect((e) => resolve(e)));
    expect(viaCallback?.message).toContain(DATABASE_GUARD_MESSAGE);

    const pool = new Pool({ connectionString: REMOTE });
    await expect(pool.query('select 1')).rejects.toThrow(DATABASE_GUARD_MESSAGE);
    await pool.end();
  });

  it('refuses a remote host given as discrete options, and an IP that is not loopback', async () => {
    for (const host of ['ep-example.neon.tech', '10.0.0.5', '127.0.0.2', '0.0.0.0', 'localhost.evil.example']) {
      await expect(new Client({ host, port: 5432, user: 'u', database: 'd' }).connect()).rejects.toThrow(DATABASE_GUARD_MESSAGE);
    }
  });

  it('blocks the app database layer (DatabaseService) from a .env-style remote URL', async () => {
    const service = new DatabaseService({ get: () => REMOTE } as unknown as ConfigService<never, true>);
    const error = await service.client.execute('select 1' as never).catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message) + String((error as { cause?: Error }).cause?.message)).toContain('TEST DATABASE GUARD');
    await service.onModuleDestroy?.();
  });

  it('lets a loopback connection through the guard (it then fails only on the closed port)', async () => {
    const error = await new Client({ host: '127.0.0.1', port: 1, user: 'u', database: 'd', connectionTimeoutMillis: 2000 })
      .connect()
      .catch((e: unknown) => e as Error);
    expect((error as Error).message).not.toContain(DATABASE_GUARD_MESSAGE);
  });

  it('rejects a remote or unparseable DATABASE_URL at setup; allows unset and loopback', () => {
    expect(() => assertTestDatabaseUrl(REMOTE)).toThrow(DATABASE_GUARD_MESSAGE);
    expect(() => assertTestDatabaseUrl('not a url')).toThrow(DATABASE_GUARD_MESSAGE);
    expect(() => assertTestDatabaseUrl(undefined)).not.toThrow();
    expect(() => assertTestDatabaseUrl('postgres://brayn_ci:brayn_ci@localhost:5432/brayn_ci')).not.toThrow();
    expect(() => assertTestDatabaseUrl('postgresql://t:t@127.0.0.1:54329/brayn_disposable')).not.toThrow();
    expect(isLoopbackDatabaseHost('LOCALHOST')).toBe(true);
    expect(isLoopbackDatabaseHost(undefined)).toBe(false);
  });

  it('still refuses after a spec loads a remote DATABASE_URL into process.env mid-run (the .env case)', async () => {
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = REMOTE;
    try {
      const service = new DatabaseService({ get: (key: string) => process.env[key] } as unknown as ConfigService<never, true>);
      await expect(service.client.execute('select 1' as never)).rejects.toBeDefined();
      const direct = await new Client({ connectionString: process.env.DATABASE_URL }).connect().catch((e: unknown) => e as Error);
      expect((direct as Error).message).toContain(DATABASE_GUARD_MESSAGE);
      await service.onModuleDestroy?.();
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });
});
