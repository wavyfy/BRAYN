/**
 * Safety guard for specs that create, delete or rewrite database state. Runs before any such step and throws unless
 * the URL names an explicit loopback address. Deliberately strict: `localhost` is refused (it can resolve to another
 * machine through hosts files or DNS), and so is a libpq `host`/`hostaddr` query parameter, which would override the
 * host in the URL. The message never repeats the URL (it may hold a password), only the host.
 */
export function assertLoopbackDatabaseUrl(url: string | undefined): string {
  if (!url) throw new Error('DATABASE_URL is not configured — this integration test requires a disposable local database.');
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new Error('Refusing to run: DATABASE_URL is not a parseable URL.');
  }
  if (target.protocol !== 'postgres:' && target.protocol !== 'postgresql:') {
    throw new Error(`Refusing to run: DATABASE_URL protocol ${target.protocol} is not postgres.`);
  }
  if (target.hostname !== '127.0.0.1' && target.hostname !== '[::1]') {
    throw new Error(`Refusing to run: database host "${target.hostname}" is not an explicit loopback address (127.0.0.1 or ::1).`);
  }
  for (const key of ['host', 'hostaddr', 'service']) {
    if (target.searchParams.has(key)) throw new Error(`Refusing to run: DATABASE_URL carries a "${key}" override.`);
  }
  return url;
}
