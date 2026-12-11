import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { decryptCredential, encryptCredential, parseEncryptionKey } from '../../common/crypto/credential-cipher';
import { AiCredentialInvalidError, AiNotConfiguredError, ValidationError } from '../../common/errors/app-error';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import { DatabaseService } from '../../database/database.service';
import { workspaceAiCredentials } from '../../database/schema/workspace-ai-credentials';
import type { Env } from '../../config/env.schema';
import { AI_PROVIDER, AiProviderFailure, type AiCredential, type AiFailureKind, type AiProvider } from './ai-provider.interface';

/** OpenAI secret keys: `sk-` then key characters (covers sk-proj-/sk-svcacct- forms). Shape check only; the provider decides validity. */
const OPENAI_KEY_SHAPE = /^sk-[A-Za-z0-9_-]{20,256}$/;

const VALIDATION_MESSAGES: Record<AiFailureKind, string> = {
  invalid_key: 'OpenAI rejected this API key. Check that it is correct, active and not expired.',
  permission_denied: 'This API key does not have permission to use the selected model.',
  quota_exceeded: 'This OpenAI account has no remaining quota. Add billing credit with OpenAI, then try again.',
  model_unavailable: 'The selected model is not available to this API key.',
  unavailable: 'OpenAI could not be reached to check this key. Try again in a moment.',
};

export type ResolvedAiCredential = AiCredential & { version: number };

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

  /** Shape + model allowlist + a live provider check. Throws ValidationError with a merchant-readable reason. */
  async validate(apiKey: string, model: string): Promise<void> {
    if (!OPENAI_KEY_SHAPE.test(apiKey)) {
      throw new ValidationError('That does not look like an OpenAI secret key (it should start with "sk-").');
    }
    if (!this.supportedModels().includes(model)) {
      throw new ValidationError('That model is not supported by BRAYN.');
    }
    try {
      await this.provider.verify({ apiKey, model });
    } catch (error) {
      if (error instanceof AiProviderFailure) throw new ValidationError(VALIDATION_MESSAGES[error.kind]);
      throw error;
    }
  }

  /** Validates, encrypts and stores (or replaces) the workspace key. Replacement bumps `version`. */
  async save(workspaceId: string, userId: string | undefined, apiKey: string, model: string): Promise<AiProviderStatus> {
    await this.validate(apiKey, model);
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
    await this.database.client
      .insert(workspaceAiCredentials)
      .values({ workspaceId, ...values, version: 1 })
      .onConflictDoUpdate({
        target: workspaceAiCredentials.workspaceId,
        set: { ...values, version: sql`${workspaceAiCredentials.version} + 1` },
      });
    this.logger.event('log', 'Workspace AI credential saved', 'WorkspaceAiCredentialService', { workspaceId, model });
    return this.status(workspaceId, true);
  }

  /** Changes the model, re-checking the stored key against it. */
  async setModel(workspaceId: string, userId: string | undefined, model: string): Promise<AiProviderStatus> {
    const row = await this.row(workspaceId);
    if (!row) throw new AiNotConfiguredError();
    await this.validate(this.decrypt(row.encryptedApiKey, workspaceId), model);
    await this.database.client
      .update(workspaceAiCredentials)
      .set({ model, status: 'active', lastErrorCode: null, lastErrorAt: null, validatedAt: new Date(), updatedByUserId: userId ?? null })
      .where(and(eq(workspaceAiCredentials.workspaceId, workspaceId), eq(workspaceAiCredentials.version, row.version)));
    return this.status(workspaceId, true);
  }

  /** Revoke = delete: no ciphertext survives, and AI features turn off immediately for new requests. */
  async revoke(workspaceId: string): Promise<void> {
    await this.database.client.delete(workspaceAiCredentials).where(eq(workspaceAiCredentials.workspaceId, workspaceId));
    this.logger.event('log', 'Workspace AI credential revoked', 'WorkspaceAiCredentialService', { workspaceId });
  }

  /** Per AI call. No credential → AiNotConfiguredError; a key known to be rejected is not sent to the provider again. */
  async resolveForUse(workspaceId: string): Promise<ResolvedAiCredential> {
    const row = await this.row(workspaceId);
    if (!row) throw new AiNotConfiguredError();
    if (row.status === 'invalid') throw new AiCredentialInvalidError();
    return { apiKey: this.decrypt(row.encryptedApiKey, workspaceId), model: row.model, version: row.version };
  }

  /**
   * Records a provider failure against the exact key version that was used, so a request that started before a
   * key replacement can never mark the new key invalid. Rejected keys become `invalid`; quota keeps the key active.
   */
  async recordFailure(workspaceId: string, version: number, kind: AiFailureKind): Promise<void> {
    if (kind === 'unavailable' || kind === 'model_unavailable') return;
    const invalid = kind === 'invalid_key' || kind === 'permission_denied';
    await this.database.client
      .update(workspaceAiCredentials)
      .set({ ...(invalid ? { status: 'invalid' as const } : {}), lastErrorCode: kind, lastErrorAt: new Date() })
      .where(and(eq(workspaceAiCredentials.workspaceId, workspaceId), eq(workspaceAiCredentials.version, version)));
  }

  /** Clears a stale quota warning after a successful call with the same key version. */
  async recordSuccess(workspaceId: string, version: number): Promise<void> {
    await this.database.client
      .update(workspaceAiCredentials)
      .set({ lastErrorCode: null, lastErrorAt: null })
      .where(
        and(
          eq(workspaceAiCredentials.workspaceId, workspaceId),
          eq(workspaceAiCredentials.version, version),
          isNotNull(workspaceAiCredentials.lastErrorCode),
        ),
      );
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
