import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI, {
  APIConnectionError,
  APIConnectionTimeoutError,
  AuthenticationError,
  InternalServerError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
} from 'openai';
import type { Responses } from 'openai/resources/responses/responses';
import { ProviderError } from '../../../../common/errors/app-error';
import { withRetry } from '../../../../common/async/retry';
import { StructuredLoggerService } from '../../../../common/logging/structured-logger.service';
import type { Env } from '../../../../config/env.schema';
import {
  AiProviderFailure,
  type AiCredential,
  type AiFailureKind,
  type AiGenerateRequest,
  type AiGenerateResult,
  type AiMessage,
  type AiProvider,
  type AiToolDefinition,
} from '../../ai-provider.interface';

/**
 * Each individual call is still a single bounded request-response round
 * trip — doc14's multi-turn tool loop (Tool Selection → Execution → Result
 * → back to the model) is orchestrated by the caller across multiple
 * `generate()` calls, not by this adapter or a stuck long-lived request, so
 * the per-call timeout stays unchanged. No locked number exists for this in
 * doc 18 (Performance Requirements only sets a qualitative "handle timeout
 * ... gracefully" target) — 30s is a judgment call, not a canonical
 * decision.
 */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * OpenAI function names must match `^[a-zA-Z0-9_-]+$`, but BRAYN tool names
 * are AI Action Control action names (e.g. `recommendation.dismiss`), which
 * are persisted and audited and must not change. So names are encoded here,
 * at the provider boundary, and decoded back on every returned tool call.
 */
function toProviderToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '-');
}

/** provider name → BRAYN name for this request's tools; refuses a request where two BRAYN names would encode to the same provider name. */
function providerToolNameMap(tools: AiToolDefinition[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const tool of tools ?? []) {
    const providerName = toProviderToolName(tool.name);
    const existing = map.get(providerName);
    if (existing !== undefined && existing !== tool.name) {
      throw new ProviderError(`Tool names "${existing}" and "${tool.name}" collide for OpenAI.`);
    }
    map.set(providerName, tool.name);
  }
  return map;
}

/** doc14 Tool Architecture → OpenAI Responses API function-tool shape. `strict: false` — BRAYN tool schemas aren't authored as OpenAI's strict-mode subset (doc19 Phase 12 step 6 scope: reuse existing schemas, don't redesign them to fit a stricter dialect). */
function toResponsesTools(tools: AiToolDefinition[] | undefined): Responses.Tool[] | undefined {
  if (!tools || tools.length === 0) {
    return undefined;
  }
  return tools.map(
    (tool): Responses.FunctionTool => ({
      type: 'function',
      name: toProviderToolName(tool.name),
      description: tool.description,
      parameters: tool.parameters,
      strict: false,
    }),
  );
}

/**
 * Maps BRAYN's provider-neutral message history to Responses API input
 * items. A `tool` message becomes a `function_call_output` item; an
 * `assistant` message carrying `toolCalls` becomes one `function_call` item
 * per call (replaying the model's own prior tool request, required so a
 * follow-up turn's history stays consistent — Responses API tool-output
 * items must reference a `function_call` item already in the input/output).
 */
function toResponsesInput(messages: AiMessage[]): Responses.ResponseInputItem[] {
  const items: Responses.ResponseInputItem[] = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      items.push({ type: 'function_call_output', call_id: message.toolCallId ?? '', output: message.content });
      continue;
    }
    if (message.toolCalls && message.toolCalls.length > 0) {
      for (const call of message.toolCalls) {
        items.push({ type: 'function_call', call_id: call.id, name: toProviderToolName(call.name), arguments: call.arguments });
      }
      continue;
    }
    items.push({ role: message.role, content: message.content });
  }
  return items;
}

/** OpenAI error → provider-neutral class. Expired and revoked keys are 401s, so they classify as invalid_key. */
export function classifyOpenAiError(error: unknown): AiFailureKind {
  if (error instanceof AuthenticationError) return 'invalid_key';
  if (error instanceof PermissionDeniedError) return 'permission_denied';
  if (isQuotaExhausted(error)) return 'quota_exceeded';
  if (error instanceof NotFoundError) return 'model_unavailable';
  return 'unavailable';
}

function isFunctionCall(item: Responses.ResponseOutputItem): item is Responses.ResponseFunctionToolCall {
  return item.type === 'function_call';
}

/**
 * Rate limits, transient network failures, and 5xx are retryable (doc 18
 * "Reliability" — retry only potentially-recoverable failures). 4xx
 * (bad request, auth, permission, not-found, unprocessable) are not:
 * retrying an invalid/rejected request wastes attempts on a failure that
 * will never succeed.
 */
function isQuotaExhausted(error: unknown): boolean {
  return error instanceof RateLimitError && error.code === 'insufficient_quota';
}

function isTransientOpenAiError(error: unknown): boolean {
  return (
    // An exhausted account (insufficient_quota) is a 429 too, but retrying cannot succeed.
    (error instanceof RateLimitError && !isQuotaExhausted(error)) ||
    error instanceof InternalServerError ||
    error instanceof APIConnectionError ||
    error instanceof APIConnectionTimeoutError
  );
}

/**
 * OpenAI implementation of the AiProvider contract (doc 12 — Model
 * Providers: provider-specific APIs/auth/request/response shapes and
 * model identifiers must not leak past this file). AiGatewayService and
 * everything above it only ever see AiProvider/AiGenerateResult.
 *
 * Uses the Responses API, not Chat Completions — OpenAI's official
 * guidance (developers.openai.com, checked for this part) is "Responses
 * is recommended for all new projects" while Chat Completions remains
 * supported but is the legacy path. `EasyInputMessage`'s
 * `{role, content}` shape is a structural match for `AiMessage`.
 *
 * BYOK: no key is held by this singleton — every call receives the calling workspace's decrypted credential
 * from AiGatewayService and builds a short-lived client for it. `maxRetries: 0` on
 * the client disables the SDK's own built-in retry so BRAYN's
 * `withRetry` (doc 18 Reliability) is the single retry authority —
 * layering both would let one call retry up to 3×3 times with
 * uncoordinated backoff.
 */
@Injectable()
export class OpenAiAdapter implements AiProvider {
  readonly name = 'openai' as const;

  constructor(
    private readonly logger: StructuredLoggerService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * A client per call: the key belongs to one workspace and is never cached on this shared singleton. Every option the
   * SDK would otherwise default from the process environment is set explicitly, so OPENAI_BASE_URL, OPENAI_ORG_ID,
   * OPENAI_PROJECT_ID, OPENAI_ADMIN_KEY or OPENAI_LOG on a deployment can never redirect a merchant key, attach the
   * platform's organisation/project to it, or log request details.
   */
  private client(credential: AiCredential): OpenAI {
    return new OpenAI({
      apiKey: credential.apiKey,
      baseURL: this.config.get('AI_OPENAI_BASE_URL', { infer: true }),
      organization: null,
      project: null,
      adminAPIKey: null,
      webhookSecret: null,
      logLevel: 'off',
      timeout: REQUEST_TIMEOUT_MS,
      maxRetries: 0,
    });
  }

  private fail(error: unknown, operation: string): never {
    const kind = error instanceof AiProviderFailure ? error.kind : classifyOpenAiError(error);
    // Error class and failure kind only — never the provider message (it can echo a masked key) or the request body.
    this.logger.event('error', `OpenAI ${operation} failed`, 'OpenAiAdapter', {
      errorType: error instanceof Error ? error.constructor.name : typeof error,
      failureKind: kind,
    });
    throw new AiProviderFailure(kind);
  }

  async verify(credential: AiCredential): Promise<void> {
    try {
      await this.client(credential).models.retrieve(credential.model);
    } catch (error) {
      this.fail(error, 'credential check');
    }
  }

  async generate(request: AiGenerateRequest, credential: AiCredential): Promise<AiGenerateResult> {
    const client = this.client(credential);
    const tools = toResponsesTools(request.tools);
    const braynToolName = providerToolNameMap(request.tools);

    const response = await withRetry(
      () => client.responses.create({ model: credential.model, input: toResponsesInput(request.messages), ...(tools ? { tools } : {}) }),
      { shouldRetry: isTransientOpenAiError },
    ).catch((error: unknown) => this.fail(error, 'request'));

    if (response.error) {
      this.fail(new AiProviderFailure('unavailable'), 'request');
    }

    const functionCalls = (response.output ?? []).filter(isFunctionCall);

    return {
      content: response.output_text,
      toolCalls:
        functionCalls.length > 0
          ? functionCalls.map((call) => ({ id: call.call_id, name: braynToolName.get(call.name) ?? call.name, arguments: call.arguments }))
          : undefined,
      model: response.model,
      provider: this.name,
      usage: response.usage
        ? {
            inputTokens: response.usage.input_tokens,
            outputTokens: response.usage.output_tokens,
            totalTokens: response.usage.total_tokens,
          }
        : undefined,
    };
  }
}
