import { describe, expect, it, vi } from 'vitest';
import {
  AiCredentialInvalidError,
  AiNotConfiguredError,
  AiQuotaExceededError,
  AiUsageLimitError,
  ProviderError,
} from '../../common/errors/app-error';
import type { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import { AiGatewayService } from './ai-gateway.service';
import { AiProviderFailure, type AiGenerateResult, type AiProvider } from './ai-provider.interface';
import type { WorkspaceAiCredentialService } from './workspace-ai-credential.service';
import type { WorkspaceAiUsageService } from './workspace-ai-usage.service';

const REQUEST = { workspaceId: 'ws_1', messages: [{ role: 'user' as const, content: 'secret prompt text' }], capability: 'test-cap' };
const RESOLVED = { apiKey: 'sk-workspace-key-0000000000000000', model: 'gpt-5.6-luna', id: 'cred_1', version: 7 };
const RESULT: AiGenerateResult = {
  content: 'hello',
  model: 'gpt-5.6-luna',
  provider: 'openai',
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
};

function setup(overrides: { provider?: Partial<AiProvider>; credentials?: Partial<WorkspaceAiCredentialService>; usage?: Partial<WorkspaceAiUsageService> } = {}) {
  const release = vi.fn();
  const provider = { name: 'openai', generate: vi.fn(async () => RESULT), verify: vi.fn(), ...overrides.provider } as unknown as AiProvider;
  const credentials = {
    resolveForUse: vi.fn(async () => RESOLVED),
    recordFailure: vi.fn(async () => undefined),
    recordSuccess: vi.fn(async () => undefined),
    ...overrides.credentials,
  } as unknown as WorkspaceAiCredentialService;
  const usage = { acquire: vi.fn(async () => release), recordTokens: vi.fn(async () => undefined), ...overrides.usage } as unknown as WorkspaceAiUsageService;
  const logger = { event: vi.fn() } as unknown as StructuredLoggerService;
  return { gateway: new AiGatewayService(provider, logger, credentials, usage), provider, credentials, usage, logger, release };
}

describe('AiGatewayService (BYOK)', () => {
  it('runs the call on the workspace credential and model, records tokens and success, and releases the slot', async () => {
    const { gateway, provider, credentials, usage, release } = setup();

    const result = await gateway.generate(REQUEST);

    expect(credentials.resolveForUse).toHaveBeenCalledWith('ws_1');
    expect(provider.generate).toHaveBeenCalledWith(REQUEST, { apiKey: RESOLVED.apiKey, model: RESOLVED.model });
    expect(usage.recordTokens).toHaveBeenCalledWith('ws_1', 10, 5);
    expect(credentials.recordSuccess).toHaveBeenCalledWith(expect.objectContaining({ id: 'cred_1', version: 7 }));
    expect(release).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ content: 'hello', latencyMs: expect.any(Number) });
  });

  it('never calls the provider when the workspace has no credential (no platform fallback)', async () => {
    const { gateway, provider, usage } = setup({ credentials: { resolveForUse: vi.fn(async () => Promise.reject(new AiNotConfiguredError())) } });
    await expect(gateway.generate(REQUEST)).rejects.toBeInstanceOf(AiNotConfiguredError);
    expect(provider.generate).not.toHaveBeenCalled();
    expect(usage.acquire).not.toHaveBeenCalled();
  });

  it('never calls the provider when the usage limit is reached', async () => {
    const { gateway, provider } = setup({ usage: { acquire: vi.fn(async () => Promise.reject(new AiUsageLimitError())) } });
    await expect(gateway.generate(REQUEST)).rejects.toBeInstanceOf(AiUsageLimitError);
    expect(provider.generate).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid_key', AiCredentialInvalidError],
    ['permission_denied', AiCredentialInvalidError],
    ['model_unavailable', AiCredentialInvalidError],
    ['quota_exceeded', AiQuotaExceededError],
    ['unavailable', ProviderError],
  ] as const)('maps a %s failure, records it against the credential id and version used, and releases the slot', async (kind, ErrorClass) => {
    const { gateway, credentials, release } = setup({ provider: { generate: vi.fn(async () => Promise.reject(new AiProviderFailure(kind))) } });

    await expect(gateway.generate(REQUEST)).rejects.toBeInstanceOf(ErrorClass);
    expect(credentials.recordFailure).toHaveBeenCalledWith(expect.objectContaining({ id: 'cred_1', version: 7 }), kind);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('turns an unexpected error into a generic ProviderError without its message', async () => {
    const { gateway } = setup({ provider: { generate: vi.fn(async () => Promise.reject(new Error('raw sk-leak detail'))) } });
    const error = await gateway.generate(REQUEST).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as Error).message).not.toContain('sk-leak');
  });

  it('logs workspace, model, capability and tokens — never the key or prompt content', async () => {
    const { gateway, logger } = setup();
    await gateway.generate({ ...REQUEST, tools: [{ name: 'recommendation.dismiss', description: 'd', parameters: {} }] });

    expect(logger.event).toHaveBeenCalledWith(
      'log',
      'AI request succeeded',
      'AiGatewayService',
      expect.objectContaining({ workspaceId: 'ws_1', model: 'gpt-5.6-luna', capability: 'test-cap', totalTokens: 15, toolsOffered: ['recommendation.dismiss'] }),
    );
    const logged = JSON.stringify((logger.event as ReturnType<typeof vi.fn>).mock.calls);
    expect(logged).not.toContain(RESOLVED.apiKey);
    expect(logged).not.toContain('secret prompt text');
  });

  it('logs a failure with the failure kind, never the key', async () => {
    const { gateway, logger } = setup({ provider: { generate: vi.fn(async () => Promise.reject(new AiProviderFailure('invalid_key'))) } });
    await gateway.generate(REQUEST).catch(() => undefined);
    expect(logger.event).toHaveBeenCalledWith('error', 'AI request failed', 'AiGatewayService', expect.objectContaining({ workspaceId: 'ws_1', failureKind: 'invalid_key' }));
    expect(JSON.stringify((logger.event as ReturnType<typeof vi.fn>).mock.calls)).not.toContain(RESOLVED.apiKey);
  });
});
