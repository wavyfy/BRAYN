/**
 * Provider-neutral AI request/response contract (doc 12 — AI Gateway).
 * Phase 12/13 consumers call through AiGatewayService only, never a
 * concrete provider, so switching/adding providers later stays behind
 * this boundary — same reasoning as ProviderAdapter for commerce
 * integrations (see integration/provider-adapter.interface.ts).
 *
 * Concrete adapters (OpenAiAdapter, ...) land in a later part — this part
 * only defines and tests the contract in isolation, matching how
 * ProviderAdapter (Phase 3) preceded ShopifyAdapter (Phase 4).
 */

/**
 * One tool the model may call this turn (doc14 Tool Architecture — "Name,
 * Purpose, Input schema"). Provider-neutral: `parameters` is a plain JSON
 * Schema object, mapped to whatever shape the concrete provider's function-
 * calling API expects (see OpenAiAdapter). Output schema/permission/side-
 * effects/validation/failure-behaviour — the rest of doc14's per-tool
 * contract — are the tool owner's concern (ai-agents domain), not the
 * Gateway's; the Gateway only ever forwards `name`/`description`/`parameters`
 * to the model.
 */
export interface AiToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/**
 * A tool invocation the model requested instead of (or before) a final
 * answer (doc12 AI Request Lifecycle — "Response OR Tool Selection").
 * `arguments` is the raw JSON string the model produced — parsing/
 * validating it is the tool executor's job, not the Gateway's.
 */
export interface AiToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface AiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  /** Empty when an `assistant` message is pure tool call(s) with no accompanying text. */
  content: string;
  /** Only on an `assistant` message that requested tool call(s) this turn. */
  toolCalls?: AiToolCall[];
  /** Only on a `tool` message — the `AiToolCall.id` this result answers. */
  toolCallId?: string;
}

export interface AiGenerateRequest {
  /**
   * BYOK: the workspace whose own AI credential pays for and authorizes this call. Required — there is no
   * platform key, so a call without a workspace cannot run. The model is the workspace's selected model; callers
   * cannot override it.
   */
  workspaceId: string;
  messages: AiMessage[];
  /** Which AI capability/agent issued this call (doc 12 — AI Observability "Agent/capability"). */
  capability?: string;
  /** Tools the model may call this turn (doc14 Tool Architecture). Omitted or empty means no tool-calling. */
  tools?: AiToolDefinition[];
}

/** A decrypted workspace credential, resolved per call by AiGatewayService and never stored by the provider. */
export interface AiCredential {
  apiKey: string;
  model: string;
}

/**
 * Provider-neutral failure classes. Adapters throw only this for provider errors, so no provider message (which
 * can echo part of an API key) ever crosses the provider boundary.
 */
export type AiFailureKind = 'invalid_key' | 'permission_denied' | 'quota_exceeded' | 'model_unavailable' | 'unavailable';

export class AiProviderFailure extends Error {
  constructor(public readonly kind: AiFailureKind) {
    super(`AI provider failure: ${kind}`);
    this.name = 'AiProviderFailure';
  }
}

/**
 * Token counts for one AI call (doc 12 — AI Gateway "Token tracking", AI
 * Observability "Token usage"). Provider-neutral shape; no cost figure
 * here — cost requires a per-model pricing table, which is a persistence/
 * analytics concern deferred past this part.
 */
export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface AiGenerateResult {
  /** Empty when the model chose to call tool(s) instead of answering — check `toolCalls` first. */
  content: string;
  /** Present when the model requested tool call(s) this turn (doc12 — "Response OR Tool Call"). The caller executes them and calls `generate()` again with the results appended as `tool` messages. */
  toolCalls?: AiToolCall[];
  /** The model that actually produced this result (echoes request.model, or the provider's configured default). */
  model: string;
  /** Which provider served this result (doc 12 — Prompt & Model Versioning, AI Observability both track "Provider"). */
  provider: string;
  /** Omitted when a provider response doesn't report usage. */
  usage?: AiUsage;
  /** Wall-clock duration of the call. Set by AiGatewayService, not the provider — doc 12 assigns latency tracking to the Gateway. */
  latencyMs?: number;
}

/**
 * Contract every AI provider implements. Provider-side failures are thrown as `AiProviderFailure` (classified,
 * no provider text); never a silent/empty result.
 */
export interface AiProvider {
  readonly name: string;
  /** One call with the given workspace credential. Implementations return `latencyMs` unset — AiGatewayService fills it in. */
  generate(request: AiGenerateRequest, credential: AiCredential): Promise<AiGenerateResult>;
  /** Cheap credential check (no generation cost): resolves when the key can use `credential.model`. */
  verify(credential: AiCredential): Promise<void>;
}

/** DI token — AiProvider is an interface and has no runtime identity of its own. */
export const AI_PROVIDER = Symbol('AI_PROVIDER');
