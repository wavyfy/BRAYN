import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AiCredentialInvalidError,
  AiQuotaExceededError,
  AppError,
  ProviderError,
} from '../../common/errors/app-error';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import type { Env } from '../../config/env.schema';
import { AI_PROVIDER, AiProviderFailure, type AiFailureKind, type AiGenerateRequest, type AiGenerateResult, type AiProvider } from './ai-provider.interface';
import { WorkspaceAiCredentialService } from './workspace-ai-credential.service';
import { WorkspaceAiUsageService } from './workspace-ai-usage.service';

/** Merchant-facing error for each provider failure class. Never includes provider text. */
function toAppError(kind: AiFailureKind): AppError {
  if (kind === 'invalid_key' || kind === 'permission_denied') return new AiCredentialInvalidError();
  if (kind === 'quota_exceeded') return new AiQuotaExceededError();
  if (kind === 'model_unavailable') return new AiCredentialInvalidError('The selected AI model is not available to this workspace\'s API key. An owner or admin can choose another model in Settings.');
  return new ProviderError('The AI provider could not be reached. Try again in a moment.');
}

/**
 * Single application-facing entry point for AI calls (doc 12 — AI
 * Gateway). Depends on the AiProvider contract, never a concrete
 * provider, so Phase 12/13 consumers stay provider-agnostic. Retry/
 * timeout policy lands once a real provider exists to apply it to
 * (Part 3).
 *
 * Owns AI observability (doc 12 — "AI Gateway" responsibilities include
 * usage/latency/observability tracking; doc 19 Phase 11 lists "AI
 * observability" as its own checklist item). Every call — success or
 * failure — gets exactly one structured event logged here, at the one
 * point that sees every provider's calls. StructuredLoggerService
 * already injects correlationId/userId/workspaceId from RequestContext
 * (doc 18 Correlation & Traceability) into every line, so this only
 * needs to attach the AI-specific fields. Never logs `messages` or
 * `content` — doc 18 Logging forbids request/response bodies.
 */
@Injectable()
export class AiGatewayService {
  constructor(
    @Inject(AI_PROVIDER) private readonly provider: AiProvider,
    private readonly logger: StructuredLoggerService,
    private readonly credentials: WorkspaceAiCredentialService,
    private readonly usage: WorkspaceAiUsageService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * BYOK: every call runs on the calling workspace's own credential — never a platform key. Missing, invalid and
   * over-limit states fail before any provider call. The credential version used is the one recorded against a
   * failure, so a key replaced mid-request is never marked invalid by the old key's failure.
   */
  async generate(request: AiGenerateRequest): Promise<AiGenerateResult> {
    if (this.config.get('BRAYN_BYOK_ENABLED', { infer: true }) !== 'true') return this.generateWithDeploymentKey(request);
    const credential = await this.credentials.resolveForUse(request.workspaceId);
    const release = await this.usage.acquire(request.workspaceId);
    const startedAt = Date.now();
    try {
      const result = await this.provider.generate(request, { apiKey: credential.apiKey, model: credential.model });
      const latencyMs = Date.now() - startedAt;
      if (result.usage) await this.usage.recordTokens(request.workspaceId, result.usage.inputTokens, result.usage.outputTokens);
      await this.credentials.recordSuccess(credential);
      this.logger.event('log', 'AI request succeeded', 'AiGatewayService', {
        workspaceId: request.workspaceId,
        provider: result.provider,
        model: result.model,
        capability: request.capability,
        latencyMs,
        inputTokens: result.usage?.inputTokens,
        outputTokens: result.usage?.outputTokens,
        totalTokens: result.usage?.totalTokens,
        // Tool names only (doc14 AI Observability "Tool selected") — never arguments/output, which may carry customer data.
        toolsOffered: request.tools?.map((tool) => tool.name),
        toolCallsRequested: result.toolCalls?.map((call) => call.name),
      });
      return { ...result, latencyMs };
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      this.logger.event('error', 'AI request failed', 'AiGatewayService', {
        workspaceId: request.workspaceId,
        provider: this.provider.name,
        model: credential.model,
        capability: request.capability,
        latencyMs,
        errorType: error instanceof Error ? error.constructor.name : typeof error,
        failureKind: error instanceof AiProviderFailure ? error.kind : undefined,
      });

      if (error instanceof AiProviderFailure) {
        await this.credentials.recordFailure(credential, error.kind);
        throw toAppError(error.kind);
      }
      if (error instanceof AppError) {
        throw error;
      }
      // Generic message: a raw error could carry provider text or request detail.
      throw new ProviderError('The AI request failed. Try again in a moment.');
    } finally {
      release();
    }
  }

  /**
   * BYOK off (default): the pre-BYOK behaviour — the deployment OPENAI_API_KEY and AI_MODEL,
   * failing closed when no key is configured. No workspace credential, usage counter or key-status change is touched.
   */
  private async generateWithDeploymentKey(request: AiGenerateRequest): Promise<AiGenerateResult> {
    const apiKey = this.config.get('OPENAI_API_KEY', { infer: true });
    if (!apiKey) throw new ProviderError('OpenAI is not configured.');
    const model = this.config.get('AI_MODEL', { infer: true });
    const startedAt = Date.now();
    try {
      const result = await this.provider.generate(request, { apiKey, model });
      const latencyMs = Date.now() - startedAt;
      this.logger.event('log', 'AI request succeeded', 'AiGatewayService', {
        workspaceId: request.workspaceId,
        provider: result.provider,
        model: result.model,
        capability: request.capability,
        latencyMs,
        inputTokens: result.usage?.inputTokens,
        outputTokens: result.usage?.outputTokens,
        totalTokens: result.usage?.totalTokens,
        toolsOffered: request.tools?.map((tool) => tool.name),
        toolCallsRequested: result.toolCalls?.map((call) => call.name),
      });
      return { ...result, latencyMs };
    } catch (error) {
      this.logger.event('error', 'AI request failed', 'AiGatewayService', {
        workspaceId: request.workspaceId,
        provider: this.provider.name,
        model,
        capability: request.capability,
        latencyMs: Date.now() - startedAt,
        errorType: error instanceof Error ? error.constructor.name : typeof error,
        failureKind: error instanceof AiProviderFailure ? error.kind : undefined,
      });
      if (error instanceof AppError) throw error;
      // A platform-key failure is not the merchant's to fix: never the "update your key in Settings" message.
      throw new ProviderError('The AI request failed. Try again in a moment.');
    }
  }
}
