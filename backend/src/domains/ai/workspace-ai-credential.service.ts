import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { decryptCredential, encryptCredential, parseEncryptionKey } from '../../common/crypto/credential-cipher';
import {
  AiCredentialInvalidError,
  AiNotConfiguredError,
  ConflictError,
  RateLimitError,
  ServiceUnavailableError,
  UnauthenticatedError,
  ValidationError,
} from '../../common/errors/app-error';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import { DatabaseService } from '../../database/database.service';
import { aiCredentialCheckWindows, workspaceAiCredentials } from '../../database/schema/workspace-ai-credentials';
import type { Env } from '../../config/env.schema';
import { ErasureLedgerGateState } from '../erasure-ledger/erasure-ledger-gate.state';
import { ErasureLedgerService } from '../erasure-ledger/erasure-ledger.service';
import { AI_PROVIDER, AiProviderFailure, type AiCredential, type AiFailureKind, type AiProvider } from './ai-provider.interface';

/** OpenAI secret keys: `sk-` then key characters (covers sk-proj-/sk-svcacct- forms). Shape check only; the provider decides validity. */
const OPENAI_KEY_SHAPE = /^sk-[A-Za-z0-9_-]{20,256}$/;

const CHANGED_WHILE_SAVING = 'The AI key changed while this was being saved. Reload and try again.';
/** Fail-closed: a key is only retired once the retirement is durably recorded, so a restore cannot bring it back. */
const NOT_RECORDED = 'The AI key could not be changed right now because BRAYN could not record the change safely. Nothing was changed. Try again in a few minutes.';

const VALIDATION_MESSAGES: Record<AiFailureKind, string> = {
  invalid_key: 'OpenAI rejected this API key. Check that it is correct, active and not expired.',
  permission_denied: 'This API key does not have permission to use the selected model.',
  quota_exceeded: 'This OpenAI account has no remaining quota. Add billing credit with OpenAI, then try again.',
  model_unavailable: 'The selected model is not available to this API key.',
  unavailable: 'OpenAI could not be reached to check this key. Try again in a moment.',
};

/** `id` + `version` identify the exact credential a request used (see recordFailure). */
export type ResolvedAiCredential = AiCredential & { id: string; version: number };

export type AiProviderStatus = {
  configured: boolean;
  provider: 'openai';
  model: string | null;
  status: 'not_configured' | 'active' | 'invalid';
  lastErrorCode: string | null;
  lastErrorAt: Date | null;
  validatedAt: Date | null;
  updatedAt: Date | null;
  /** Last four characters of the key; owners/admins only. */
  keyHint?: string | null;
  supportedModels: string[];
};

/**
 * Workspace BYOK credentials (one OpenAI key per workspace). The plaintext key exists only in memory: on its way
 * in (validated, then encrypted) and per AI call (decrypted by `resolveForUse`). It is never returned, logged or
 * placed in a prompt.
 */
@Injectable()
export class WorkspaceAiCredentialService {
  constructor(
    private readonly database: DatabaseService,
    private readonly config: ConfigService<Env, true>,
    @Inject(AI_PROVIDER) private readonly provider: AiProvider,
    private readonly logger: StructuredLoggerService,
    private readonly ledger: ErasureLedgerService,
    private readonly gate: ErasureLedgerGateState,
  ) {}

  supportedModels(): string[] {
    const defaultModel = this.config.get('AI_MODEL', { infer: true });
    const extra = this.config.get('AI_SUPPORTED_MODELS', { infer: true }).split(',').map((m) => m.trim()).filter(Boolean);
    return [...new Set([defaultModel, ...extra])];
  }

  private key(): Buffer {
    return parseEncryptionKey(this.config.get('BRAYN_CREDENTIAL_ENCRYPTION_KEY', { infer: true }));
  }

  private async row(workspaceId: string) {
    const [row] = await this.database.client
      .select()
      .from(workspaceAiCredentials)
      .where(eq(workspaceAiCredentials.workspaceId, workspaceId))
      .limit(1);
    return row;
  }

  async status(workspaceId: string, includeKeyHint: boolean): Promise<AiProviderStatus> {
    const row = await this.row(workspaceId);
    return {
      configured: Boolean(row),
      provider: 'openai',
      model: row?.model ?? null,
      status: row ? row.status : 'not_configured',
      lastErrorCode: row?.lastErrorCode ?? null,
      lastErrorAt: row?.lastErrorAt ?? null,
      validatedAt: row?.validatedAt ?? null,
      updatedAt: row?.updatedAt ?? null,
      ...(includeKeyHint ? { keyHint: row?.keyHint ?? null } : {}),
      supportedModels: this.supportedModels(),
    };
  }

  /**
   * Shape + model allowlist + a live provider check, counted against the caller's hourly check budget. Throws
   * ValidationError with a merchant-readable reason, or RateLimitError when the budget is spent.
   */
  async validate(userId: string | undefined, apiKey: string, model: string): Promise<void> {
    if (!OPENAI_KEY_SHAPE.test(apiKey)) {
      throw new ValidationError('That does not look like an OpenAI secret key (it should start with "sk-").');
    }
    if (!this.supportedModels().includes(model)) {
      throw new ValidationError('That model is not supported by BRAYN.');
    }
    await this.consumeCheck(userId);
    try {
      await this.provider.verify({ apiKey, model });
    } catch (error) {
      if (error instanceof AiProviderFailure) throw new ValidationError(VALIDATION_MESSAGES[error.kind]);
      throw error;
    }
  }

  /**
   * Validates, encrypts and stores (or replaces) the workspace key. A first key is a plain insert. Replacing a key
   * retires the old one: the retirement (row id + the version being replaced) is durably recorded in the erasure ledger
   * first (503 and no change if it cannot be),
   * then the row is overwritten only if it is still that version (version + 1), so a restore of an older backup can
   * delete the retired key again (ErasureLedgerReplayService). A concurrent change makes this fail with a conflict.
   */
  async save(workspaceId: string, userId: string | undefined, apiKey: string, model: string): Promise<AiProviderStatus> {
    await this.validate(userId, apiKey, model);
    const now = new Date();
    const values = {
      provider: 'openai' as const,
      encryptedApiKey: encryptCredential(apiKey, this.key()),
      keyHint: apiKey.slice(-4),
      model,
      status: 'active' as const,
      lastErrorCode: null,
      lastErrorAt: null,
      validatedAt: now,
      updatedByUserId: userId ?? null,
      updatedAt: now,
    };
    const existing = await this.row(workspaceId);
    if (!existing) {
      const inserted = await this.database.client
        .insert(workspaceAiCredentials)
        .values({ workspaceId, ...values, version: 1 })
        .onConflictDoNothing({ target: workspaceAiCredentials.workspaceId })
        .returning({ id: workspaceAiCredentials.id });
      if (inserted.length === 0) throw new ConflictError(CHANGED_WHILE_SAVING);
    } else {
      await this.ledger.runRetirement(
        { kind: 'ai_credential_revocation', workspaceId, credentialId: existing.id, version: existing.version, action: 'replaced' },
        (mark) =>
          this.database.transaction(async (tx) => {
            const replaced = await tx
              .update(workspaceAiCredentials)
              .set({ ...values, version: sql`${workspaceAiCredentials.version} + 1` })
              .where(
                and(
                  eq(workspaceAiCredentials.id, existing.id),
                  eq(workspaceAiCredentials.workspaceId, workspaceId),
                  eq(workspaceAiCredentials.version, existing.version),
                ),
              )
              .returning({ id: workspaceAiCredentials.id });
            // Unmarked, the retirement is settled as aborted (ErasureLedgerService.runRetirement) and never replayed.
            if (replaced.length === 0) throw new ConflictError(CHANGED_WHILE_SAVING);
            await mark(tx);
          }),
        NOT_RECORDED,
      );
    }
    this.logger.event('log', 'Workspace AI credential saved', 'WorkspaceAiCredentialService', { workspaceId, model });
    return this.status(workspaceId, true);
  }

  /** Changes the model, re-checking the stored key against it. Bumps `version` so stale in-flight failures are ignored. */
  async setModel(workspaceId: string, userId: string | undefined, model: string): Promise<AiProviderStatus> {
    const row = await this.row(workspaceId);
    if (!row) throw new AiNotConfiguredError();
    await this.validate(userId, this.decrypt(row.encryptedApiKey, workspaceId), model);
    await this.database.client
      .update(workspaceAiCredentials)
      .set({
        model,
        status: 'active',
        lastErrorCode: null,
        lastErrorAt: null,
        validatedAt: new Date(),
        updatedByUserId: userId ?? null,
        updatedAt: new Date(),
        version: sql`${workspaceAiCredentials.version} + 1`,
      })
      .where(and(eq(workspaceAiCredentials.id, row.id), eq(workspaceAiCredentials.version, row.version)));
    return this.status(workspaceId, true);
  }

  /**
   * Revoke = delete: no ciphertext survives, and AI features turn off immediately for new requests. Recorded in the
   * erasure ledger first (row id + version; 503 and no change if it cannot be), so a restore of an older backup deletes
   * the key again. A re-added key
   * gets a new row id and is never touched by that replay.
   */
  async revoke(workspaceId: string): Promise<void> {
    const existing = await this.row(workspaceId);
    if (!existing) return;
    await this.ledger.runRetirement(
      { kind: 'ai_credential_revocation', workspaceId, credentialId: existing.id, version: existing.version, action: 'revoked' },
      (mark) =>
        this.database.transaction(async (tx) => {
          const deleted = await tx
            .delete(workspaceAiCredentials)
            .where(and(eq(workspaceAiCredentials.id, existing.id), eq(workspaceAiCredentials.workspaceId, workspaceId)))
            .returning({ id: workspaceAiCredentials.id });
          if (deleted.length > 0) {
            await mark(tx);
            return;
          }
          // The key was revoked and re-added meanwhile: never delete a key the caller has not seen.
          const [other] = await tx
            .select({ id: workspaceAiCredentials.id })
            .from(workspaceAiCredentials)
            .where(eq(workspaceAiCredentials.workspaceId, workspaceId));
          if (other) throw new ConflictError(CHANGED_WHILE_SAVING);
        }),
      NOT_RECORDED,
    );
    this.logger.event('log', 'Workspace AI credential revoked', 'WorkspaceAiCredentialService', { workspaceId });
  }

  /** Per AI call. No credential → AiNotConfiguredError; a key known to be rejected is not sent to the provider again. */
  async resolveForUse(workspaceId: string): Promise<ResolvedAiCredential> {
    // While restore reconciliation is pending a restored row may hold a retired key: no AI call may use it. HTTP
    // routes are already closed by RestoreGateGuard; this also covers AI calls from jobs and event handlers.
    if (!this.gate.isOpen()) throw new ServiceUnavailableError('AI is unavailable while BRAYN completes a data recovery check.');
    const row = await this.row(workspaceId);
    if (!row) throw new AiNotConfiguredError();
    if (row.status === 'invalid') throw new AiCredentialInvalidError();
    return { apiKey: this.decrypt(row.encryptedApiKey, workspaceId), model: row.model, id: row.id, version: row.version };
  }

  /**
   * Records a provider failure against the exact credential that was used (row id AND version), so a request that
   * started before a replacement, model change or revoke + re-add can never mark the current credential invalid.
   * Rejected keys become `invalid`; quota keeps the key active.
   */
  async recordFailure(used: Pick<ResolvedAiCredential, 'id' | 'version'>, kind: AiFailureKind): Promise<void> {
    if (kind === 'unavailable' || kind === 'model_unavailable') return;
    const invalid = kind === 'invalid_key' || kind === 'permission_denied';
    await this.database.client
      .update(workspaceAiCredentials)
      .set({ ...(invalid ? { status: 'invalid' as const } : {}), lastErrorCode: kind, lastErrorAt: new Date() })
      .where(and(eq(workspaceAiCredentials.id, used.id), eq(workspaceAiCredentials.version, used.version)));
  }

  /** Clears a stale quota warning after a successful call with the same credential (id and version). */
  async recordSuccess(used: Pick<ResolvedAiCredential, 'id' | 'version'>): Promise<void> {
    await this.database.client
      .update(workspaceAiCredentials)
      .set({ lastErrorCode: null, lastErrorAt: null })
      .where(
        and(
          eq(workspaceAiCredentials.id, used.id),
          eq(workspaceAiCredentials.version, used.version),
          isNotNull(workspaceAiCredentials.lastErrorCode),
        ),
      );
  }

  /**
   * One live provider check from this user's hourly budget, atomically in PostgreSQL: bounded across instances and
   * with Redis down. Fails closed — no identified user, or a database error, means no provider call.
   */
  private async consumeCheck(userId: string | undefined): Promise<void> {
    if (!userId) throw new UnauthenticatedError('A signed-in user is required to check an AI key.');
    const limit = this.config.get('AI_CREDENTIAL_CHECKS_PER_HOUR', { infer: true });
    const windowStart = new Date();
    windowStart.setUTCMinutes(0, 0, 0);
    const counted = await this.database.client
      .insert(aiCredentialCheckWindows)
      .values({ userId, windowStart, checks: 1 })
      .onConflictDoUpdate({
        target: [aiCredentialCheckWindows.userId, aiCredentialCheckWindows.windowStart],
        set: { checks: sql`${aiCredentialCheckWindows.checks} + 1` },
        setWhere: sql`${aiCredentialCheckWindows.checks} < ${limit}`,
      })
      .returning({ checks: aiCredentialCheckWindows.checks });
    if (counted.length === 0) {
      throw new RateLimitError('Too many AI key checks. Try again within the hour.');
    }
  }

  private decrypt(payload: string, workspaceId: string): string {
    try {
      return decryptCredential(payload, this.key());
    } catch {
      // Wrong/rotated BRAYN_CREDENTIAL_ENCRYPTION_KEY or tampered ciphertext: the merchant must re-enter the key.
      this.logger.event('error', 'Workspace AI credential could not be decrypted', 'WorkspaceAiCredentialService', { workspaceId });
      throw new AiCredentialInvalidError();
    }
  }
}
