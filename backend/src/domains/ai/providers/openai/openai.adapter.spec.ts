import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StructuredLoggerService } from '../../../../common/logging/structured-logger.service';
import { ProviderError } from '../../../../common/errors/app-error';
import { AiProviderFailure } from '../../ai-provider.interface';
import { OpenAiAdapter } from './openai.adapter';
import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../../../config/env.schema';

const mockCreate = vi.fn();
const mockRetrieve = vi.fn();
const mockConstructor = vi.fn();

vi.mock('openai', () => {
  class APIError extends Error {
    constructor(public code?: string) {
      super('provider message with sk-proj-****abcd');
    }
  }
  return {
    default: class MockOpenAI {
      responses = { create: mockCreate };
      models = { retrieve: mockRetrieve };
      constructor(options: unknown) {
        mockConstructor(options);
      }
    },
    APIConnectionError: class APIConnectionError extends APIError {},
    APIConnectionTimeoutError: class APIConnectionTimeoutError extends APIError {},
    InternalServerError: class InternalServerError extends APIError {},
    RateLimitError: class RateLimitError extends APIError {},
    AuthenticationError: class AuthenticationError extends APIError {},
    PermissionDeniedError: class PermissionDeniedError extends APIError {},
    NotFoundError: class NotFoundError extends APIError {},
  };
});

function makeLogger(): StructuredLoggerService {
  return { event: vi.fn() } as unknown as StructuredLoggerService;
}

const BASE_URL = 'https://api.openai.com/v1';
function makeConfig(): ConfigService<Env, true> {
  return { get: vi.fn((key: string) => (key === 'AI_OPENAI_BASE_URL' ? BASE_URL : undefined)) } as unknown as ConfigService<Env, true>;
}

const CRED = { apiKey: 'sk-test-workspace-key-0000000000', model: 'gpt-5.6-luna' };
const request = { workspaceId: 'ws_1', messages: [{ role: 'user' as const, content: 'hi' }] };

describe('OpenAiAdapter', () => {
  beforeEach(() => {
    mockCreate.mockReset();
    mockConstructor.mockReset();
  });

  it('builds a short-lived client per call with the workspace key, bounded timeout and no SDK retry', async () => {
    mockCreate.mockResolvedValue({ output_text: 'hello', model: 'gpt-5.6-luna' });
    const adapter = new OpenAiAdapter(makeLogger(), makeConfig());
    expect(mockConstructor).not.toHaveBeenCalled();

    await adapter.generate(request, CRED);
    await adapter.generate(request, { ...CRED, apiKey: 'sk-other-workspace-key-111111111' });

    // Every env-defaulted SDK option is pinned: the configured endpoint only, no platform org/project/admin key, no SDK logging.
    const pinned = { baseURL: BASE_URL, organization: null, project: null, adminAPIKey: null, webhookSecret: null, logLevel: 'off', timeout: 30_000, maxRetries: 0 };
    expect(mockConstructor).toHaveBeenNthCalledWith(1, { apiKey: CRED.apiKey, ...pinned });
    expect(mockConstructor).toHaveBeenNthCalledWith(2, { apiKey: 'sk-other-workspace-key-111111111', ...pinned });
  });

  it('uses the workspace credential model', async () => {
    mockCreate.mockResolvedValue({ output_text: 'hello', model: 'gpt-5.6-luna-mini' });
    await new OpenAiAdapter(makeLogger(), makeConfig()).generate(request, { ...CRED, model: 'gpt-5.6-luna-mini' });
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-5.6-luna-mini' }));
  });

  it('verify() checks the key against the model without generating', async () => {
    mockRetrieve.mockResolvedValue({ id: 'gpt-5.6-luna' });
    await new OpenAiAdapter(makeLogger(), makeConfig()).verify(CRED);
    expect(mockRetrieve).toHaveBeenCalledWith('gpt-5.6-luna');
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['AuthenticationError', undefined, 'invalid_key'],
    ['PermissionDeniedError', undefined, 'permission_denied'],
    ['RateLimitError', 'insufficient_quota', 'quota_exceeded'],
    ['NotFoundError', undefined, 'model_unavailable'],
    ['InternalServerError', undefined, 'unavailable'],
  ])('classifies %s (%s) as %s and never passes provider text on', async (name, code, kind) => {
    const openai = (await import('openai')) as unknown as Record<string, new (code?: string) => Error>;
    mockRetrieve.mockRejectedValue(new openai[name](code));
    const logger = makeLogger();
    const error = await new OpenAiAdapter(logger, makeConfig()).verify(CRED).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AiProviderFailure);
    expect((error as AiProviderFailure).kind).toBe(kind);
    expect((error as Error).message).not.toContain('sk-');
    expect(JSON.stringify((logger.event as ReturnType<typeof vi.fn>).mock.calls)).not.toContain('sk-');
  });

  it('does not retry an exhausted-quota 429, but retries an ordinary rate limit', async () => {
    const openai = (await import('openai')) as unknown as Record<string, new (code?: string) => Error>;
    mockCreate.mockRejectedValueOnce(new openai.RateLimitError('insufficient_quota'));
    await expect(new OpenAiAdapter(makeLogger(), makeConfig()).generate(request, CRED)).rejects.toMatchObject({ kind: 'quota_exceeded' });
    expect(mockCreate).toHaveBeenCalledTimes(1);

    mockCreate.mockReset();
    mockCreate.mockRejectedValueOnce(new openai.RateLimitError('rate_limit_exceeded')).mockResolvedValueOnce({ output_text: 'ok', model: 'm' });
    await expect(new OpenAiAdapter(makeLogger(), makeConfig()).generate(request, CRED)).resolves.toMatchObject({ content: 'ok' });
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it('passes messages through as the Responses API input', async () => {
    mockCreate.mockResolvedValue({ output_text: 'hello', model: 'gpt-5.6-luna' });
    const adapter = new OpenAiAdapter(makeLogger(), makeConfig());

    await adapter.generate(request, CRED);

    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ input: request.messages }));
  });

  it('converts an OpenAI response with usage into the provider-neutral result shape', async () => {
    mockCreate.mockResolvedValue({
      output_text: 'hello back',
      model: 'gpt-5.6-luna',
      usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
    });
    const adapter = new OpenAiAdapter(makeLogger(), makeConfig());

    const result = await adapter.generate(request, CRED);

    expect(result).toEqual({
      content: 'hello back',
      model: 'gpt-5.6-luna',
      provider: 'openai',
      usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
    });
  });

  it('omits usage when the OpenAI response reports none', async () => {
    mockCreate.mockResolvedValue({ output_text: 'hi', model: 'gpt-5.6-luna' });
    const adapter = new OpenAiAdapter(makeLogger(), makeConfig());

    const result = await adapter.generate(request, CRED);

    expect(result.usage).toBeUndefined();
  });

  it('turns an unclassified rejection into an unavailable failure, logging only the error type', async () => {
    mockCreate.mockRejectedValue(new Error('network reset'));
    const logger = makeLogger();
    const adapter = new OpenAiAdapter(logger, makeConfig());

    await expect(adapter.generate(request, CRED)).rejects.toMatchObject({ kind: 'unavailable' });
    expect(logger.event).toHaveBeenCalledWith(
      'error',
      'OpenAI request failed',
      'OpenAiAdapter',
      expect.objectContaining({ errorType: 'Error', failureKind: 'unavailable' }),
    );
  });

  it('treats a response error field as unavailable without echoing it', async () => {
    mockCreate.mockResolvedValue({ error: { message: 'model overloaded' } });
    const error = await new OpenAiAdapter(makeLogger(), makeConfig()).generate(request, CRED).catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: 'unavailable' });
    expect((error as Error).message).not.toContain('overloaded');
  });

  describe('tool calling (doc19 Phase 12 step 6)', () => {
    it('omits tools from the request when none are supplied (existing steps 1-5 behavior unchanged)', async () => {
      mockCreate.mockResolvedValue({ output_text: 'hello', model: 'gpt-5.6-luna' });
      const adapter = new OpenAiAdapter(makeLogger(), makeConfig());

      await adapter.generate(request, CRED);

      const call = mockCreate.mock.calls[0][0] as Record<string, unknown>;
      expect(call).not.toHaveProperty('tools');
    });

    it('maps AiToolDefinition[] to the Responses API function-tool shape', async () => {
      mockCreate.mockResolvedValue({ output_text: 'hello', model: 'gpt-5.6-luna' });
      const adapter = new OpenAiAdapter(makeLogger(), makeConfig());

      await adapter.generate({
        ...request,
        tools: [{ name: 'get_thing', description: 'Gets a thing.', parameters: { type: 'object', properties: {} } }],
      }, CRED);

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          tools: [
            {
              type: 'function',
              name: 'get_thing',
              description: 'Gets a thing.',
              parameters: { type: 'object', properties: {} },
              strict: false,
            },
          ],
        }),
      );
    });

    it('returns toolCalls when the model requests a function call instead of a final answer', async () => {
      mockCreate.mockResolvedValue({
        output_text: '',
        model: 'gpt-5.6-luna',
        output: [{ type: 'function_call', call_id: 'call_1', name: 'get_thing', arguments: '{"id":"123"}' }],
      });
      const adapter = new OpenAiAdapter(makeLogger(), makeConfig());

      const result = await adapter.generate({
        ...request,
        tools: [{ name: 'get_thing', description: 'Gets a thing.', parameters: {} }],
      }, CRED);

      expect(result.toolCalls).toEqual([{ id: 'call_1', name: 'get_thing', arguments: '{"id":"123"}' }]);
      expect(result.content).toBe('');
    });

    it('omits toolCalls from the result when the model returns only text', async () => {
      mockCreate.mockResolvedValue({ output_text: 'hi', model: 'gpt-5.6-luna', output: [] });
      const adapter = new OpenAiAdapter(makeLogger(), makeConfig());

      const result = await adapter.generate(request, CRED);

      expect(result.toolCalls).toBeUndefined();
    });

    it('maps a tool result message to a function_call_output input item, replaying the prior function_call', async () => {
      mockCreate.mockResolvedValue({ output_text: 'final answer', model: 'gpt-5.6-luna' });
      const adapter = new OpenAiAdapter(makeLogger(), makeConfig());

      await adapter.generate({
        workspaceId: 'ws_1',
        messages: [
          { role: 'user', content: 'question' },
          { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'get_thing', arguments: '{}' }] },
          { role: 'tool', content: '{"result":"ok"}', toolCallId: 'call_1' },
        ],
      }, CRED);

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          input: [
            { role: 'user', content: 'question' },
            { type: 'function_call', call_id: 'call_1', name: 'get_thing', arguments: '{}' },
            { type: 'function_call_output', call_id: 'call_1', output: '{"result":"ok"}' },
          ],
        }),
      );
    });

    describe('tool names outside OpenAI\'s ^[a-zA-Z0-9_-]+$ pattern (AI Action Control names like recommendation.dismiss)', () => {
      const dottedTools = [
        { name: 'get_customer_activity_history', description: 'Read.', parameters: {} },
        { name: 'recommendation.dismiss', description: 'Dismiss.', parameters: {} },
      ];

      it('sends an OpenAI-valid encoded name, leaving already-valid names unchanged', async () => {
        mockCreate.mockResolvedValue({ output_text: 'ok', model: 'gpt-5.6-luna' });
        const adapter = new OpenAiAdapter(makeLogger(), makeConfig());

        await adapter.generate({ ...request, tools: dottedTools }, CRED);

        const sent = (mockCreate.mock.calls[0][0] as { tools: { name: string }[] }).tools.map((tool) => tool.name);
        expect(sent).toEqual(['get_customer_activity_history', 'recommendation-dismiss']);
        for (const name of sent) expect(name).toMatch(/^[a-zA-Z0-9_-]+$/);
      });

      it('decodes a returned tool call back to the BRAYN action name', async () => {
        mockCreate.mockResolvedValue({
          output_text: '',
          model: 'gpt-5.6-luna',
          output: [{ type: 'function_call', call_id: 'call_1', name: 'recommendation-dismiss', arguments: '{}' }],
        });
        const adapter = new OpenAiAdapter(makeLogger(), makeConfig());

        const result = await adapter.generate({ ...request, tools: dottedTools }, CRED);

        expect(result.toolCalls).toEqual([{ id: 'call_1', name: 'recommendation.dismiss', arguments: '{}' }]);
      });

      it('replays a prior dotted tool call in the history under its encoded name', async () => {
        mockCreate.mockResolvedValue({ output_text: 'done', model: 'gpt-5.6-luna' });
        const adapter = new OpenAiAdapter(makeLogger(), makeConfig());

        await adapter.generate({
          workspaceId: 'ws_1',
          tools: dottedTools,
          messages: [
            { role: 'user', content: 'question' },
            { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'recommendation.dismiss', arguments: '{}' }] },
            { role: 'tool', content: '{"ok":true}', toolCallId: 'call_1' },
          ],
        }, CRED);

        const input = (mockCreate.mock.calls[0][0] as { input: { name?: string }[] }).input;
        expect(input[1]).toMatchObject({ type: 'function_call', name: 'recommendation-dismiss' });
      });

      it('refuses, without calling OpenAI, when two tool names would encode to the same OpenAI name', async () => {
        const adapter = new OpenAiAdapter(makeLogger(), makeConfig());

        await expect(
          adapter.generate({
            ...request,
            tools: [
              { name: 'a.b', description: '', parameters: {} },
              { name: 'a-b', description: '', parameters: {} },
            ],
          }, CRED),
        ).rejects.toThrow(ProviderError);
        expect(mockCreate).not.toHaveBeenCalled();
      });
    });
  });

  it('never logs the workspace API key', async () => {
    mockCreate.mockRejectedValue(new Error('boom'));
    const logger = makeLogger();
    await new OpenAiAdapter(logger, makeConfig()).generate(request, { ...CRED, apiKey: 'sk-super-secret-value-0000000000' }).catch(() => undefined);
    expect(JSON.stringify((logger.event as ReturnType<typeof vi.fn>).mock.calls)).not.toContain('sk-super-secret-value');
  });
});
