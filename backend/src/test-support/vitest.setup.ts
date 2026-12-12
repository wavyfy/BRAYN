// Runs before every spec file (vitest.config.mts setupFiles). See database-guard.ts.
import { Client } from 'pg';
import { assertTestDatabaseUrl, installDatabaseGuard } from './database-guard';

assertTestDatabaseUrl(process.env.DATABASE_URL);
installDatabaseGuard(Client as unknown as Parameters<typeof installDatabaseGuard>[0]);
