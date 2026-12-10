import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { ProviderError } from '../common/errors/app-error';
import type { Env } from '../config/env.schema';
// Side effect: every drizzle query error reaching application code is the sanitized driver error (no SQL/params).
import './safe-db-error';

export const POOL_CONNECTION_TIMEOUT_MS = 5_000;

/**
 * Thin wrapper around the Drizzle/node-postgres connection. Lazily
 * connects on first real use rather than at app boot, so the rest of the
 * app still starts cleanly when DATABASE_URL isn't configured yet (see
 * "29. BRAYN Technology Stack" §8-9 — PostgreSQL via Neon, Drizzle ORM).
 *
 * Fails closed with ProviderError when something tries to use the
 * database without it being configured, matching AuthGuard's pattern
 * from Step 4 rather than silently no-op-ing.
 */
@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  private pool?: Pool;
  private db?: NodePgDatabase;

  constructor(private readonly config: ConfigService<Env, true>) {}

  isConfigured(): boolean {
    return Boolean(this.config.get('DATABASE_URL', { infer: true }));
  }

  get client(): NodePgDatabase {
    return this.connect().db;
  }

  /**
   * We check the client out ourselves instead of letting drizzle's pool path do it: drizzle runs `begin` outside its
   * try/finally, so a failed `begin` (dropped connection, restart) never released the client and ten of them hang
   * every query on the instance. A client whose `begin` failed, or whose rollback/commit failed (an error that is not
   * the callback's own), is in an unknown state and is destroyed rather than returned to the pool.
   */
  async transaction<T>(fn: (tx: NodePgDatabase) => Promise<T>): Promise<T> {
    const { pool } = this.connect();
    const client = await pool.connect();
    let callbackError: { error: unknown } | undefined;
    let broken = false;
    // pg-pool drops its idle error listener at checkout; an 'error' on a checked-out client between queries would
    // otherwise be an uncaught exception that kills the process. Mark the client broken instead.
    const onClientError = () => {
      broken = true;
    };
    client.on('error', onClientError);
    try {
      // drizzle's transaction callback receives a transaction-scoped query
      // builder that shares the same query API surface as the top-level db.
      return await drizzle(client).transaction(async (tx) => {
        try {
          return await fn(tx as unknown as NodePgDatabase);
        } catch (error) {
          callbackError = { error };
          throw error;
        }
      });
    } catch (error) {
      broken ||= !callbackError || callbackError.error !== error;
      throw error;
    } finally {
      client.removeListener('error', onClientError);
      client.release(broken);
    }
  }

  async ping(): Promise<void> {
    const { pool } = this.connect();
    await pool.query('SELECT 1');
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.end();
  }

  private connect(): { pool: Pool; db: NodePgDatabase } {
    const connectionString = this.config.get('DATABASE_URL', { infer: true });
    if (!connectionString) {
      throw new ProviderError('Database is not configured.');
    }

    if (!this.pool || !this.db) {
      // 5s matches the lock-wait budgets (lock-wait.ts): an exhausted pool fails the request fast instead of hanging it forever.
      this.pool = new Pool({ connectionString, connectionTimeoutMillis: POOL_CONNECTION_TIMEOUT_MS });
      // An idle client dropped by the server emits 'error' on the pool; unhandled, it would crash the process.
      this.pool.on('error', () => this.logger.warn('Idle database client error; the pool will replace it.'));
      this.db = drizzle(this.pool);
    }

    return { pool: this.pool, db: this.db };
  }
}
