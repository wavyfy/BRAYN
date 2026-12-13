import { date, integer, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { id, timestamps, workspaceId } from './columns';
import { users } from './users';
import { workspaces } from './workspaces';

/**
 * BYOK (approved product decision, Dec 2026): every workspace supplies its own AI provider key; BRAYN never
 * funds merchant AI usage and never falls back to a platform key. One active credential per workspace.
 *
 * `encryptedApiKey` is AES-256-GCM ciphertext (common/crypto/credential-cipher, BRAYN_CREDENTIAL_ENCRYPTION_KEY),
 * same scheme as `integrations.credentials`. The plaintext key is never stored, returned, logged or put in a
 * prompt; only `keyHint` (last four characters) is shown back to owners/admins.
 *
 * Failures are recorded against the exact credential a request used — row `id` AND `version`. `version` increments on
 * every key replacement and model change; `id` is new after revoke + re-add (revoke deletes the row, so no
 * ciphertext survives). A request that started earlier can therefore never mark the current credential invalid.
 */
export const workspaceAiCredentials = pgTable(
  'workspace_ai_credentials',
  {
    id: id(),
    workspaceId: workspaceId().references(() => workspaces.id),
    provider: text('provider', { enum: ['openai'] }).notNull(),
    encryptedApiKey: text('encrypted_api_key').notNull(),
    keyHint: text('key_hint').notNull(),
    model: text('model').notNull(),
    status: text('status', { enum: ['active', 'invalid'] }).notNull(),
    /** Last provider failure classification: invalid_key | permission_denied | quota_exceeded. Null after success. */
    lastErrorCode: text('last_error_code'),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
    validatedAt: timestamp('validated_at', { withTimezone: true }).notNull(),
    version: integer('version').notNull().default(1),
    updatedByUserId: uuid('updated_by_user_id'),
    ...timestamps(),
  },
  (t) => [uniqueIndex('workspace_ai_credentials_workspace_uq').on(t.workspaceId)],
);

/** Per-workspace daily AI usage (UTC day): bounds spend on the merchant's own key and backs the Settings usage line. */
export const workspaceAiUsageDaily = pgTable(
  'workspace_ai_usage_daily',
  {
    workspaceId: workspaceId().references(() => workspaces.id),
    day: date('day').notNull(),
    requests: integer('requests').notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.day] })],
);

/**
 * Live credential checks (validate, save, model change) per user per UTC hour. Counted in PostgreSQL so the bound
 * holds across API instances and does not depend on Redis (whose rate limiter fails open).
 * shortcut: past windows are never pruned (one small row per user per active hour); add cleanup if it grows.
 */
export const aiCredentialCheckWindows = pgTable(
  'ai_credential_check_windows',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    checks: integer('checks').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.userId, t.windowStart] })],
);
