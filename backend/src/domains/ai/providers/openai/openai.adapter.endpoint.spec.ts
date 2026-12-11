import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ConfigService } from '@nestjs/config';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { StructuredLoggerService } from '../../../../common/logging/structured-logger.service';
import type { Env } from '../../../../config/env.schema';
import { OpenAiAdapter } from './openai.adapter';

/**
 * Real OpenAI SDK against two local servers: the configured endpoint and a decoy named by the deployment's
 * OPENAI_BASE_URL. Proves a workspace key reaches only the configured endpoint, without the platform's
 * organisation/project headers, whatever OPENAI_* variables the process environment carries.
 */
type Seen = { path: string; headers: IncomingHttpHeaders };

function startServer(seen: Seen[]): Promise<Server> {
  const server = createServer((req, res) => {
    seen.push({ path: req.url ?? '', headers: req.headers });
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url?.startsWith('/v1/models/')) {
        res.end(JSON.stringify({ id: 'gpt-test', object: 'model', created: 0, owned_by: 'test' }));
        return;
      }
      res.end(
        JSON.stringify({
          id: 'resp_1',
          object: 'response',
          created_at: 0,
          status: 'completed',
          model: 'gpt-test',
          output: [{ type: 'message', id: 'msg_1', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const url = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

describe('OpenAiAdapter endpoint pinning (real SDK, local servers)', () => {
  const configured: Seen[] = [];
  const decoy: Seen[] = [];
  let configuredServer: Server;
  let decoyServer: Server;
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    configuredServer = await startServer(configured);
    decoyServer = await startServer(decoy);
    Object.assign(process.env, {
      OPENAI_BASE_URL: url(decoyServer),
      OPENAI_ORG_ID: 'org-platform-decoy',
      OPENAI_PROJECT_ID: 'proj_platform_decoy',
      OPENAI_API_KEY: 'sk-platform-decoy-key-000000000000',
      OPENAI_ADMIN_KEY: 'sk-admin-decoy-key-0000000000000000',
      OPENAI_LOG: 'debug',
    });
  });

  afterAll(async () => {
    process.env = savedEnv;
    await new Promise((resolve) => configuredServer.close(resolve));
    await new Promise((resolve) => decoyServer.close(resolve));
  });

  it('sends the workspace key only to AI_OPENAI_BASE_URL, with no platform org/project or other key', async () => {
    const config = { get: vi.fn(() => url(configuredServer)) } as unknown as ConfigService<Env, true>;
    const logger = { event: vi.fn() } as unknown as StructuredLoggerService;
    const sdkLog = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const adapter = new OpenAiAdapter(logger, config);
    const credential = { apiKey: 'sk-test-workspace-endpoint-key-0001', model: 'gpt-test' };

    await adapter.verify(credential);
    await adapter.generate({ workspaceId: 'ws_1', messages: [{ role: 'user', content: 'hi' }] }, credential);

    expect(decoy).toHaveLength(0);
    expect(configured.map((request) => request.path)).toEqual(['/v1/models/gpt-test', '/v1/responses']);
    for (const request of configured) {
      expect(request.headers.authorization).toBe(`Bearer ${credential.apiKey}`);
      expect(request.headers['openai-organization']).toBeUndefined();
      expect(request.headers['openai-project']).toBeUndefined();
      expect(JSON.stringify(request.headers)).not.toContain('decoy');
    }
    // OPENAI_LOG=debug is ignored: the SDK logs nothing (its debug output would include request details).
    expect(sdkLog).not.toHaveBeenCalled();
    sdkLog.mockRestore();
  });
});
