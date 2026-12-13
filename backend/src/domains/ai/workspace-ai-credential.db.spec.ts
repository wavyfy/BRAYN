import { randomUUID } from 'node:crypto';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../app.module';
import { registerHttpLogging } from '../../common/logging/http-logging.hook';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import { DatabaseService } from '../../database/database.service';
import { canonicalCustomers } from '../../database/schema/canonical-customers';
import { users } from '../../database/schema/users';
import { aiCredentialCheckWindows, workspaceAiCredentials, workspaceAiUsageDaily } from '../../database/schema/workspace-ai-credentials';
import { workspaceMemberships } from '../../database/schema/workspace-memberships';
import { workspaces } from '../../database/schema/workspaces';
import { AI_PROVIDER, AiProviderFailure, type AiCredential, type AiGenerateRequest } from './ai-provider.interface';

// The bearer token IS the Clerk user id here; everything after token verification is the real path.
vi.mock('@clerk/backend', () => ({ verifyToken: vi.fn(async (token: string) => ({ sub: token })) }));

const KEY_A = 'sk-test-workspace-a-000000000000000001';
const KEY_A2 = 'sk-test-workspace-a-000000000000000002';
const KEY_B = 'sk-test-workspace-b-000000000000000003';
const MODEL = 'gpt-5.6-luna';
const ALT_MODEL = 'gpt-test-alt';

/** Synthetic provider: keys containing "bad"/"quota" fail verification; generate is per-test. */
const provider = {
  name: 'openai',
  verify: vi.fn(async (credential: AiCredential) => {
    if (credential.apiKey.includes('bad')) throw new AiProviderFailure('invalid_key');
    if (credential.apiKey.includes('quota')) throw new AiProviderFailure('quota_exceeded');
  }),
  generate: vi.fn(async (_request: AiGenerateRequest, credential: AiCredential) => ({ content: `answered with ${credential.apiKey.slice(-4)}`, model: credential.model, provider: 'openai', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } })),
};

describe('Workspace BYOK AI credentials (HTTP, real guards, cipher and database)', { timeout: 120_000 }, () => {
  let app: NestFastifyApplication;
  let db: DatabaseService;
  const createdWorkspaces: string[] = [];
  const createdClerkIds: string[] = [];
  let previousClerkKey: string | undefined;
  let previousModels: string | undefined;
  let previousByok: string | undefined;

  /** One API instance (its own Nest app, config and in-memory state) over the shared database. */
  async function makeApp() {
    const ref = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AI_PROVIDER).useValue(provider).compile();
    const instance = ref.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    registerHttpLogging(instance.getHttpAdapter().getInstance(), new StructuredLoggerService());
    await instance.init();
    await instance.getHttpAdapter().getInstance().ready();
    return { instance, db: ref.get(DatabaseService) };
  }

  beforeAll(async () => {
    // The auth guard needs a configured provider key before it calls the (mocked) verifyToken; CI has none.
    previousClerkKey = process.env.CLERK_SECRET_KEY;
    process.env.CLERK_SECRET_KEY = 'test-secret';
    previousModels = process.env.AI_SUPPORTED_MODELS;
    process.env.AI_SUPPORTED_MODELS = ALT_MODEL;
    previousByok = process.env.BRAYN_BYOK_ENABLED;
    process.env.BRAYN_BYOK_ENABLED = 'true';
    ({ instance: app, db } = await makeApp());
    if (!db.isConfigured()) throw new Error('DATABASE_URL is not configured — this integration test requires a database.');
  });

  afterAll(async () => {
    if (createdWorkspaces.length) {
      await db.client.delete(workspaceAiUsageDaily).where(inArray(workspaceAiUsageDaily.workspaceId, createdWorkspaces));
      await db.client.delete(workspaceAiCredentials).where(inArray(workspaceAiCredentials.workspaceId, createdWorkspaces));
      await db.client.delete(canonicalCustomers).where(inArray(canonicalCustomers.workspaceId, createdWorkspaces));
      await db.client.delete(workspaceMemberships).where(inArray(workspaceMemberships.workspaceId, createdWorkspaces));
      await db.client.delete(workspaces).where(inArray(workspaces.id, createdWorkspaces));
    }
    if (createdClerkIds.length) {
      const created = await db.client.select({ id: users.id }).from(users).where(inArray(users.clerkUserId, createdClerkIds));
      if (created.length) await db.client.delete(aiCredentialCheckWindows).where(inArray(aiCredentialCheckWindows.userId, created.map((user) => user.id)));
      await db.client.delete(users).where(inArray(users.clerkUserId, createdClerkIds));
    }
    await app?.close();
    if (previousClerkKey === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = previousClerkKey;
    if (previousModels === undefined) delete process.env.AI_SUPPORTED_MODELS;
    else process.env.AI_SUPPORTED_MODELS = previousModels;
    if (previousByok === undefined) delete process.env.BRAYN_BYOK_ENABLED;
    else process.env.BRAYN_BYOK_ENABLED = previousByok;
  });

  beforeEach(() => {
    provider.generate.mockClear();
    provider.verify.mockClear();
  });

  async function workspaceWith(roles: Array<'owner' | 'admin' | 'analyst' | 'support'>) {
    const [ws] = await db.client.insert(workspaces).values({ name: `byok-${randomUUID()}` }).returning();
    createdWorkspaces.push(ws.id);
    const tokens: Record<string, string> = {};
    for (const role of roles) {
      const token = `user_byok_${randomUUID()}`;
      createdClerkIds.push(token);
      const [user] = await db.client.insert(users).values({ clerkUserId: token }).returning();
      await db.client.insert(workspaceMemberships).values({ workspaceId: ws.id, userId: user.id, role });
      tokens[role] = token;
    }
    return { id: ws.id, tokens };
  }

  const call = (method: 'GET' | 'PUT' | 'PATCH' | 'DELETE' | 'POST', url: string, token: string, payload?: unknown) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload: payload as object } : {}) });
  const provider$ = (wsId: string) => `/workspaces/${wsId}/ai-provider`;
  const ask = (wsId: string, token: string) =>
    call('POST', `/workspaces/${wsId}/merchant-business-analyst/ask`, token, { question: 'How many customers do we have?' });

  it('owner saves a validated key; responses carry only a hint and the database holds ciphertext', async () => {
    const ws = await workspaceWith(['owner']);
    expect((await call('GET', provider$(ws.id), ws.tokens.owner)).json()).toMatchObject({ configured: false, status: 'not_configured' });

    expect((await call('PUT', provider$(ws.id), ws.tokens.owner, { apiKey: 'not-a-key', model: MODEL })).statusCode).toBe(400);
    expect((await call('PUT', provider$(ws.id), ws.tokens.owner, { apiKey: KEY_A, model: 'unsupported-model' })).statusCode).toBe(400);
    const rejected = await call('PUT', provider$(ws.id), ws.tokens.owner, { apiKey: 'sk-test-bad-key-0000000000000000', model: MODEL });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.body).not.toContain('sk-test-bad');

    const saved = await call('PUT', provider$(ws.id), ws.tokens.owner, { apiKey: KEY_A, model: MODEL });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ configured: true, status: 'active', model: MODEL, keyHint: '0001' });
    expect(saved.body).not.toContain(KEY_A);

    const [row] = await db.client.select().from(workspaceAiCredentials).where(eq(workspaceAiCredentials.workspaceId, ws.id));
    expect(row.encryptedApiKey).not.toContain(KEY_A);
    expect(row.encryptedApiKey).not.toContain('sk-');
    expect(row.version).toBe(1);

    const status = await call('GET', provider$(ws.id), ws.tokens.owner);
    expect(status.body).not.toContain(KEY_A);
    expect(status.json().usage).toMatchObject({ requests: 0, dailyRequestLimit: 500 });

    const validate = await call('POST', `${provider$(ws.id)}/validate`, ws.tokens.owner, { apiKey: 'sk-test-quota-key-00000000000000', model: MODEL });
    expect(validate.statusCode).toBe(400);
    expect(validate.json().error.message).toContain('quota');
  });

  it('only owner/admin manage the key; other members see availability without the hint', async () => {
    const ws = await workspaceWith(['owner', 'admin', 'analyst', 'support']);
    expect((await call('PUT', provider$(ws.id), ws.tokens.admin, { apiKey: KEY_A, model: MODEL })).statusCode).toBe(200);
    for (const role of ['analyst', 'support'] as const) {
      expect((await call('PUT', provider$(ws.id), ws.tokens[role], { apiKey: KEY_A2, model: MODEL })).statusCode).toBe(403);
      expect((await call('PATCH', provider$(ws.id), ws.tokens[role], { model: MODEL })).statusCode).toBe(403);
      expect((await call('DELETE', provider$(ws.id), ws.tokens[role])).statusCode).toBe(403);
      expect((await call('POST', `${provider$(ws.id)}/validate`, ws.tokens[role], { apiKey: KEY_A2, model: MODEL })).statusCode).toBe(403);
      const status = await call('GET', provider$(ws.id), ws.tokens[role]);
      expect(status.json()).toMatchObject({ configured: true, status: 'active' });
      expect(status.json()).not.toHaveProperty('keyHint');
      expect(status.json()).not.toHaveProperty('usage');
    }
    // Every member's AI requests use the workspace key.
    expect((await ask(ws.id, ws.tokens.support)).statusCode).toBe(201);
    expect(provider.generate.mock.calls[0][1].apiKey).toBe(KEY_A);
  });

  it('isolates workspaces: each workspace uses only its own key, and no cross-workspace access', async () => {
    const a = await workspaceWith(['owner']);
    const b = await workspaceWith(['owner']);
    await call('PUT', provider$(a.id), a.tokens.owner, { apiKey: KEY_A, model: MODEL });
    await call('PUT', provider$(b.id), b.tokens.owner, { apiKey: KEY_B, model: MODEL });

    expect((await call('GET', provider$(a.id), b.tokens.owner)).statusCode).toBe(403);
    expect((await call('DELETE', provider$(a.id), b.tokens.owner)).statusCode).toBe(403);
    expect((await ask(a.id, b.tokens.owner)).statusCode).toBe(403);

    await ask(a.id, a.tokens.owner);
    await ask(b.id, b.tokens.owner);
    expect(provider.generate.mock.calls.map((c) => c[1].apiKey)).toEqual([KEY_A, KEY_B]);
  });

  it('without a key, AI features refuse with AI_NOT_CONFIGURED and never reach a provider (no platform fallback)', async () => {
    const ws = await workspaceWith(['owner']);
    const [customer] = await db.client.insert(canonicalCustomers).values({ workspaceId: ws.id, primaryEmail: `c-${randomUUID()}@example.com` }).returning();

    const res = await ask(ws.id, ws.tokens.owner);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('AI_NOT_CONFIGURED');
    const summary = await call('POST', `/workspaces/${ws.id}/customers/${customer.id}/summary`, ws.tokens.owner);
    expect(summary.statusCode).toBe(409);
    expect(summary.json().error.code).toBe('AI_NOT_CONFIGURED');
    expect(provider.generate).not.toHaveBeenCalled();
  });

  it('a rejected key becomes invalid and is not sent again; quota keeps the key active', async () => {
    const ws = await workspaceWith(['owner']);
    await call('PUT', provider$(ws.id), ws.tokens.owner, { apiKey: KEY_A, model: MODEL });

    provider.generate.mockRejectedValueOnce(new AiProviderFailure('quota_exceeded'));
    const quota = await ask(ws.id, ws.tokens.owner);
    expect(quota.statusCode).toBe(429);
    expect(quota.json().error.code).toBe('AI_QUOTA_EXCEEDED');
    expect((await call('GET', provider$(ws.id), ws.tokens.owner)).json()).toMatchObject({ status: 'active', lastErrorCode: 'quota_exceeded' });

    // A later success clears the quota warning.
    expect((await ask(ws.id, ws.tokens.owner)).statusCode).toBe(201);
    expect((await call('GET', provider$(ws.id), ws.tokens.owner)).json()).toMatchObject({ status: 'active', lastErrorCode: null });

    provider.generate.mockRejectedValueOnce(new AiProviderFailure('invalid_key'));
    const invalid = await ask(ws.id, ws.tokens.owner);
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().error.code).toBe('AI_CREDENTIAL_INVALID');
    expect((await call('GET', provider$(ws.id), ws.tokens.owner)).json()).toMatchObject({ status: 'invalid', lastErrorCode: 'invalid_key' });

    provider.generate.mockClear();
    expect((await ask(ws.id, ws.tokens.owner)).statusCode).toBe(422);
    expect(provider.generate).not.toHaveBeenCalled();

    // Replacing the key restores AI.
    await call('PUT', provider$(ws.id), ws.tokens.owner, { apiKey: KEY_A2, model: MODEL });
    expect((await ask(ws.id, ws.tokens.owner)).statusCode).toBe(201);
    expect(provider.generate.mock.calls.at(-1)?.[1].apiKey).toBe(KEY_A2);
  });

  it('a key replaced during an in-flight request is not marked invalid by the old key failing', async () => {
    const ws = await workspaceWith(['owner']);
    await call('PUT', provider$(ws.id), ws.tokens.owner, { apiKey: KEY_A, model: MODEL });

    let fail!: () => void;
    provider.generate.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (fail = () => reject(new AiProviderFailure('invalid_key')))),
    );
    const inFlight = ask(ws.id, ws.tokens.owner);
    await vi.waitFor(() => expect(provider.generate).toHaveBeenCalledTimes(1), { timeout: 15_000 });
    expect((await call('PUT', provider$(ws.id), ws.tokens.owner, { apiKey: KEY_A2, model: MODEL })).statusCode).toBe(200);
    fail();
    expect((await inFlight).statusCode).toBe(422);

    const status = (await call('GET', provider$(ws.id), ws.tokens.owner)).json();
    expect(status).toMatchObject({ status: 'active', keyHint: '0002', lastErrorCode: null });
    expect((await ask(ws.id, ws.tokens.owner)).statusCode).toBe(201);
  });

  /** Holds the next provider call open; `fail()` rejects it with `kind`. */
  function holdNextGenerate(kind: 'invalid_key' | 'permission_denied') {
    let fail!: () => void;
    provider.generate.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = () => reject(new AiProviderFailure(kind)))));
    return () => fail();
  }

  it('revoke then re-add: a request on the revoked key failing does not mark the new key invalid', async () => {
    const ws = await workspaceWith(['owner']);
    await call('PUT', provider$(ws.id), ws.tokens.owner, { apiKey: KEY_A, model: MODEL });
    const [before] = await db.client.select().from(workspaceAiCredentials).where(eq(workspaceAiCredentials.workspaceId, ws.id));

    const fail = holdNextGenerate('invalid_key');
    const inFlight = ask(ws.id, ws.tokens.owner);
    await vi.waitFor(() => expect(provider.generate).toHaveBeenCalledTimes(1), { timeout: 15_000 });
    expect((await call('DELETE', provider$(ws.id), ws.tokens.owner)).statusCode).toBe(204);
    expect((await call('PUT', provider$(ws.id), ws.tokens.owner, { apiKey: KEY_A2, model: MODEL })).statusCode).toBe(200);
    const [after] = await db.client.select().from(workspaceAiCredentials).where(eq(workspaceAiCredentials.workspaceId, ws.id));
    // The version number repeats after a revoke; the row id does not — that is what keeps the new key safe.
    expect(after.version).toBe(before.version);
    expect(after.id).not.toBe(before.id);
    fail();
    expect((await inFlight).statusCode).toBe(422);

    expect((await call('GET', provider$(ws.id), ws.tokens.owner)).json()).toMatchObject({ status: 'active', keyHint: '0002', lastErrorCode: null });
    expect((await ask(ws.id, ws.tokens.owner)).statusCode).toBe(201);
  });

  it('model change: a stale request on the old model failing does not mark the key invalid', async () => {
    const ws = await workspaceWith(['owner']);
    await call('PUT', provider$(ws.id), ws.tokens.owner, { apiKey: KEY_A, model: MODEL });

    const fail = holdNextGenerate('permission_denied');
    const inFlight = ask(ws.id, ws.tokens.owner);
    await vi.waitFor(() => expect(provider.generate).toHaveBeenCalledTimes(1), { timeout: 15_000 });
    const patched = await call('PATCH', provider$(ws.id), ws.tokens.owner, { model: ALT_MODEL });
    expect(patched.statusCode).toBe(200);
    fail();
    expect((await inFlight).statusCode).toBe(422);

    expect((await call('GET', provider$(ws.id), ws.tokens.owner)).json()).toMatchObject({ status: 'active', model: ALT_MODEL, lastErrorCode: null });
    expect((await ask(ws.id, ws.tokens.owner)).statusCode).toBe(201);
    expect(provider.generate).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ model: ALT_MODEL }));
  });

  it('bounds live key checks per user across instances with Redis failing open, and fails closed before the provider', async () => {
    const previousLimit = process.env.AI_CREDENTIAL_CHECKS_PER_HOUR;
    process.env.AI_CREDENTIAL_CHECKS_PER_HOUR = '3';
    const first = await makeApp();
    const second = await makeApp();
    try {
      const ws = await workspaceWith(['owner']);
      const check = (instance: NestFastifyApplication, url: string, method: 'POST' | 'PUT' = 'POST') =>
        instance.inject({ method, url, headers: { authorization: `Bearer ${ws.tokens.owner}` }, payload: { apiKey: KEY_A, model: MODEL } });
      provider.verify.mockClear();

      // Three checks spread over two instances (validate, validate, save) use the whole hourly budget.
      expect((await check(first.instance, `${provider$(ws.id)}/validate`)).statusCode).toBe(200);
      expect((await check(second.instance, `${provider$(ws.id)}/validate`)).statusCode).toBe(200);
      expect((await check(first.instance, provider$(ws.id), 'PUT')).statusCode).toBe(200);
      // The fourth is refused on either instance, for validate, save and model change, without a provider call.
      const refused = await check(second.instance, `${provider$(ws.id)}/validate`);
      expect(refused.statusCode).toBe(429);
      expect(refused.json().error.code).toBe('RATE_LIMITED');
      expect((await check(first.instance, provider$(ws.id), 'PUT')).statusCode).toBe(429);
      expect(
        (await second.instance.inject({ method: 'PATCH', url: provider$(ws.id), headers: { authorization: `Bearer ${ws.tokens.owner}` }, payload: { model: ALT_MODEL } })).statusCode,
      ).toBe(429);
      expect(provider.verify).toHaveBeenCalledTimes(3);
      // Normal AI use is not affected by the key-check budget.
      expect((await ask(ws.id, ws.tokens.owner)).statusCode).toBe(201);
    } finally {
      await first.instance.close();
      await second.instance.close();
      if (previousLimit === undefined) delete process.env.AI_CREDENTIAL_CHECKS_PER_HOUR;
      else process.env.AI_CREDENTIAL_CHECKS_PER_HOUR = previousLimit;
    }
  });

  it('enforces the daily request limit and counts usage', async () => {
    const ws = await workspaceWith(['owner']);
    await call('PUT', provider$(ws.id), ws.tokens.owner, { apiKey: KEY_A, model: MODEL });
    expect((await ask(ws.id, ws.tokens.owner)).statusCode).toBe(201);
    expect((await call('GET', provider$(ws.id), ws.tokens.owner)).json().usage).toMatchObject({ requests: 1, inputTokens: 3, outputTokens: 2 });

    await db.client.update(workspaceAiUsageDaily).set({ requests: 500 }).where(eq(workspaceAiUsageDaily.workspaceId, ws.id));
    provider.generate.mockClear();
    const limited = await ask(ws.id, ws.tokens.owner);
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('AI_USAGE_LIMIT');
    expect(provider.generate).not.toHaveBeenCalled();
  });

  it('changes the model after re-checking the stored key, and revoke deletes the credential', async () => {
    const ws = await workspaceWith(['owner']);
    expect((await call('PATCH', provider$(ws.id), ws.tokens.owner, { model: MODEL })).statusCode).toBe(409);
    await call('PUT', provider$(ws.id), ws.tokens.owner, { apiKey: KEY_A, model: MODEL });
    const patched = await call('PATCH', provider$(ws.id), ws.tokens.owner, { model: MODEL });
    expect(patched.statusCode).toBe(200);
    expect(provider.verify).toHaveBeenLastCalledWith({ apiKey: KEY_A, model: MODEL });

    expect((await call('DELETE', provider$(ws.id), ws.tokens.owner)).statusCode).toBe(204);
    expect(await db.client.select().from(workspaceAiCredentials).where(eq(workspaceAiCredentials.workspaceId, ws.id))).toEqual([]);
    expect((await ask(ws.id, ws.tokens.owner)).json().error.code).toBe('AI_NOT_CONFIGURED');
  });
});
