/**
 * Test-only database guard (installed for every vitest run by vitest.setup.ts). Tests may reach PostgreSQL only on
 * the loopback interface: the disposable local database or CI's service container. Anything else — the development
 * or production Neon database a `backend/.env` points at — is refused before a socket is opened.
 *
 * Why at the driver: specs that build AppModule/ConfigModule.forRoot() load `backend/.env` into process.env during
 * the run, after any check on the starting environment, so only the connection itself is a reliable choke point.
 * Fail closed: no escape hatch; an unparseable or remote target is refused.
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const DATABASE_GUARD_MESSAGE = 'TEST DATABASE GUARD: tests may only connect to PostgreSQL on 127.0.0.1/localhost';

export function isLoopbackDatabaseHost(host: unknown): boolean {
  return typeof host === 'string' && LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/** Throws unless `url` is unset/empty or names a loopback host. */
export function assertTestDatabaseUrl(url: string | undefined): void {
  if (!url) return;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error(`${DATABASE_GUARD_MESSAGE} (DATABASE_URL is not a parseable URL).`);
  }
  if (!isLoopbackDatabaseHost(host)) throw new Error(`${DATABASE_GUARD_MESSAGE} (DATABASE_URL points elsewhere).`);
}

interface GuardableClient {
  prototype: { _connect: (this: { host?: unknown }, callback: (error?: Error) => void) => unknown };
}

const GUARDED = Symbol.for('brayn.testDatabaseGuard');

/**
 * Wraps pg's `Client.prototype._connect` — the single path behind `client.connect()` (callback and promise forms)
 * and every `Pool` connection. Idempotent.
 */
export function installDatabaseGuard(Client: GuardableClient): void {
  const proto = Client.prototype as GuardableClient['prototype'] & { [GUARDED]?: true };
  if (proto[GUARDED]) return;
  const original = proto._connect;
  if (typeof original !== 'function') throw new Error(`${DATABASE_GUARD_MESSAGE} (pg Client._connect not found; guard cannot install).`);
  proto._connect = function guardedConnect(this: { host?: unknown }, callback) {
    if (!isLoopbackDatabaseHost(this.host)) {
      // The host is not echoed: a misconfigured value could carry credentials.
      const error = new Error(`${DATABASE_GUARD_MESSAGE}; refused a connection to another host.`);
      process.nextTick(() => callback(error));
      return undefined;
    }
    return original.call(this, callback);
  };
  proto[GUARDED] = true;
}
