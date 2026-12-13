import { randomUUID } from 'node:crypto';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfiguration } from '../../config/configuration';
import { AuthGuard } from '../../common/auth/auth.guard';
import { AllExceptionsFilter } from '../../common/errors/all-exceptions.filter';
import { registerMultipart } from '../../common/http/fastify-adapter-options';
import { registerHttpLogging } from '../../common/logging/http-logging.hook';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import { LoggingModule } from '../../common/logging/logging.module';
import { DatabaseModule } from '../../database/database.module';
import { DatabaseService } from '../../database/database.service';
import { merchantKnowledgeChunks, merchantKnowledgeDocuments } from '../../database/schema/merchant-knowledge-documents';
import { users } from '../../database/schema/users';
import { workspaceMemberships } from '../../database/schema/workspace-memberships';
import { workspaces } from '../../database/schema/workspaces';
import { WorkspaceModule } from '../workspace/workspace.module';
import { MerchantKnowledgeDocumentController } from './merchant-knowledge-document.controller';
import { MerchantKnowledgeDocumentService } from './merchant-knowledge-document.service';
import { buildDocx, buildPdf } from './knowledge-test-fixtures';

// The bearer token IS the Clerk user id here; everything after token verification is the real path.
vi.mock('@clerk/backend', () => ({ verifyToken: vi.fn(async (token: string) => ({ sub: token })) }));

function multipart(fileName: string, data: Buffer, field = 'file') {
  const boundary = `----brayn${randomUUID()}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  return {
    payload: Buffer.concat([head, data, Buffer.from(`\r\n--${boundary}--\r\n`)]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

describe('Knowledge documents (HTTP, real guard, parser and database)', { timeout: 120_000 }, () => {
  let app: NestFastifyApplication;
  let db: DatabaseService;
  let documents: MerchantKnowledgeDocumentService;
  const createdWorkspaces: string[] = [];
  const createdClerkIds: string[] = [];
  let previousClerkKey: string | undefined;
  let previousFlag: string | undefined;

  beforeAll(async () => {
    previousClerkKey = process.env.CLERK_SECRET_KEY;
    process.env.CLERK_SECRET_KEY = 'test-secret';
    previousFlag = process.env.BRAYN_KNOWLEDGE_DOCUMENTS_ENABLED;
    process.env.BRAYN_KNOWLEDGE_DOCUMENTS_ENABLED = 'true';
    const ref = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, load: [loadConfiguration] }), LoggingModule, DatabaseModule, WorkspaceModule],
      controllers: [MerchantKnowledgeDocumentController],
      providers: [MerchantKnowledgeDocumentService, { provide: APP_GUARD, useClass: AuthGuard }],
    }).compile();
    db = ref.get(DatabaseService);
    documents = ref.get(MerchantKnowledgeDocumentService);
    if (!db.isConfigured()) throw new Error('DATABASE_URL is not configured — this integration test requires a database.');
    app = ref.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.useGlobalFilters(new AllExceptionsFilter(new StructuredLoggerService()));
    await registerMultipart(app);
    registerHttpLogging(app.getHttpAdapter().getInstance(), new StructuredLoggerService());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    if (createdWorkspaces.length) {
      await db.client.delete(merchantKnowledgeChunks).where(inArray(merchantKnowledgeChunks.workspaceId, createdWorkspaces));
      await db.client.delete(merchantKnowledgeDocuments).where(inArray(merchantKnowledgeDocuments.workspaceId, createdWorkspaces));
      await db.client.delete(workspaceMemberships).where(inArray(workspaceMemberships.workspaceId, createdWorkspaces));
      await db.client.delete(workspaces).where(inArray(workspaces.id, createdWorkspaces));
    }
    if (createdClerkIds.length) await db.client.delete(users).where(inArray(users.clerkUserId, createdClerkIds));
    if (previousClerkKey === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = previousClerkKey;
    if (previousFlag === undefined) delete process.env.BRAYN_KNOWLEDGE_DOCUMENTS_ENABLED;
    else process.env.BRAYN_KNOWLEDGE_DOCUMENTS_ENABLED = previousFlag;
    await app?.close();
  });

  async function workspaceWith(roles: Array<'owner' | 'admin' | 'analyst' | 'support'>) {
    const [ws] = await db.client.insert(workspaces).values({ name: `kb-${randomUUID()}` }).returning();
    createdWorkspaces.push(ws.id);
    const tokens: Record<string, string> = {};
    for (const role of roles) {
      const token = `user_kb_${randomUUID()}`;
      createdClerkIds.push(token);
      const [user] = await db.client.insert(users).values({ clerkUserId: token }).returning();
      await db.client.insert(workspaceMemberships).values({ workspaceId: ws.id, userId: user.id, role });
      tokens[role] = token;
    }
    return { id: ws.id, tokens };
  }

  const upload = (workspaceId: string, token: string, fileName: string, data: Buffer, field?: string) => {
    const body = multipart(fileName, data, field);
    return app.inject({
      method: 'POST',
      url: `/workspaces/${workspaceId}/knowledge-documents`,
      headers: { authorization: `Bearer ${token}`, ...body.headers },
      payload: body.payload,
    });
  };
  const list = (workspaceId: string, token: string) =>
    app.inject({ method: 'GET', url: `/workspaces/${workspaceId}/knowledge-documents`, headers: { authorization: `Bearer ${token}` } });

  it('uploads PDF, DOCX, TXT and Markdown, chunks them, and lists metadata without extracted text', async () => {
    const ws = await workspaceWith(['owner']);
    const files: Array<[string, Buffer]> = [
      ['returns.pdf', buildPdf(['Refunds are accepted within 30 days of delivery.'])],
      ['wholesale.docx', buildDocx(['Wholesale minimum is 50 units per style.'])],
      ['notes.txt', Buffer.from('Peak season is Diwali.\n\nWe ship from Pune.')],
      ['faq.md', Buffer.from('# FAQ\n\nGift wrapping costs extra.')],
    ];
    for (const [name, data] of files) {
      const res = await upload(ws.id, ws.tokens.owner, name, data);
      expect(res.statusCode, `${name}: ${res.body}`).toBe(201);
      expect(res.json()).toMatchObject({ fileName: name, status: 'ready', failureReason: null, chunkCount: 1 });
    }

    const res = await list(ws.id, ws.tokens.owner);
    expect(res.statusCode).toBe(200);
    expect(res.json().map((d: { fileType: string }) => d.fileType).sort()).toEqual(['docx', 'md', 'pdf', 'txt']);
    expect(res.body).not.toContain('Refunds are accepted');
  });

  it('rejects unsupported, spoofed, empty and oversized files without creating a document', async () => {
    const ws = await workspaceWith(['owner']);
    const cases: Array<[string, Buffer]> = [
      ['malware.exe', Buffer.from('MZ\x90\x00')],
      ['page.html', Buffer.from('<script>alert(1)</script>')],
      ['fake.pdf', Buffer.from('MZ not a pdf')],
      ['empty.txt', Buffer.alloc(0)],
    ];
    for (const [name, data] of cases) {
      const res = await upload(ws.id, ws.tokens.owner, name, data);
      expect(res.statusCode, name).toBe(400);
    }
    const tooBig = await upload(ws.id, ws.tokens.owner, 'big.txt', Buffer.alloc(10 * 1024 * 1024 + 1, 'a'));
    expect(tooBig.statusCode).toBe(400);
    expect(tooBig.json().error.message).toContain('10 MB');

    const wrongField = await upload(ws.id, ws.tokens.owner, 'notes.txt', Buffer.from('hello'), 'attachment');
    expect(wrongField.statusCode).toBe(400);

    const notMultipart = await app.inject({
      method: 'POST',
      url: `/workspaces/${ws.id}/knowledge-documents`,
      headers: { authorization: `Bearer ${ws.tokens.owner}`, 'content-type': 'application/json' },
      payload: { text: 'hi' },
    });
    expect(notMultipart.statusCode).toBe(400);
    expect((await list(ws.id, ws.tokens.owner)).json()).toEqual([]);
  });

  it('records parse failures, lets a re-upload retry them, and rejects duplicates of a ready file', async () => {
    const ws = await workspaceWith(['owner']);
    const encrypted = buildPdf(['secret'], { encrypted: true });
    const first = await upload(ws.id, ws.tokens.owner, 'locked.pdf', encrypted);
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ status: 'failed', failureReason: 'encrypted', chunkCount: null });

    const retry = await upload(ws.id, ws.tokens.owner, 'locked.pdf', encrypted);
    expect(retry.json()).toMatchObject({ id: first.json().id, status: 'failed', failureReason: 'encrypted' });

    const corrupt = await upload(ws.id, ws.tokens.owner, 'bad.txt', Buffer.from([0xff, 0xfe, 0x00, 0x41]));
    expect(corrupt.json()).toMatchObject({ status: 'failed', failureReason: 'parse_failed' });

    const ok = Buffer.from('Same-day dispatch before 2pm.');
    expect((await upload(ws.id, ws.tokens.owner, 'dispatch.txt', ok)).statusCode).toBe(201);
    const dup = await upload(ws.id, ws.tokens.owner, 'dispatch-copy.txt', ok);
    expect(dup.statusCode).toBe(409);
  });

  it('shows a processing row abandoned by a restart as interrupted and lets it be retried', async () => {
    const ws = await workspaceWith(['owner']);
    const data = Buffer.from('Interrupted processing retry text.');
    const { createHash } = await import('node:crypto');
    await db.client.insert(merchantKnowledgeDocuments).values({
      workspaceId: ws.id,
      title: 'stuck',
      fileName: 'stuck.txt',
      fileType: 'txt',
      sizeBytes: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
      status: 'processing',
      updatedAt: new Date(Date.now() - 10 * 60 * 1000),
    });
    expect((await list(ws.id, ws.tokens.owner)).json()[0]).toMatchObject({ status: 'failed', failureReason: 'interrupted' });
    const retried = await upload(ws.id, ws.tokens.owner, 'stuck.txt', data);
    expect(retried.json()).toMatchObject({ status: 'ready', chunkCount: 1 });
  });

  it('allows only owner/admin to upload or delete; every member can list', async () => {
    const ws = await workspaceWith(['owner', 'admin', 'analyst', 'support']);
    for (const role of ['analyst', 'support'] as const) {
      expect((await upload(ws.id, ws.tokens[role], 'x.txt', Buffer.from(`by ${role}`))).statusCode).toBe(403);
    }
    const created = await upload(ws.id, ws.tokens.admin, 'admin.txt', Buffer.from('Uploaded by an admin.'));
    expect(created.statusCode).toBe(201);
    expect((await list(ws.id, ws.tokens.analyst)).json()).toHaveLength(1);

    const del = (token: string) =>
      app.inject({
        method: 'DELETE',
        url: `/workspaces/${ws.id}/knowledge-documents/${created.json().id}`,
        headers: { authorization: `Bearer ${token}` },
      });
    expect((await del(ws.tokens.support)).statusCode).toBe(403);
    expect((await del(ws.tokens.owner)).statusCode).toBe(204);
    expect((await del(ws.tokens.owner)).statusCode).toBe(404);
    const chunks = await db.client.select().from(merchantKnowledgeChunks).where(eq(merchantKnowledgeChunks.documentId, created.json().id));
    expect(chunks).toEqual([]);
    // No extracted text survives anywhere: the document row is gone and retrieval finds nothing.
    expect(await documents.search(ws.id, 'Uploaded by an admin')).toEqual([]);
    expect(await db.client.select().from(merchantKnowledgeDocuments).where(eq(merchantKnowledgeDocuments.id, created.json().id))).toEqual([]);
  });

  it('isolates workspaces: no listing, deleting or retrieving another workspace\'s documents', async () => {
    const a = await workspaceWith(['owner']);
    const b = await workspaceWith(['owner']);
    const doc = await upload(a.id, a.tokens.owner, 'secret-a.txt', Buffer.from('Zanzibar supplier discount code alpha.'));
    expect(doc.statusCode).toBe(201);

    // B's owner is not a member of A.
    expect((await list(a.id, b.tokens.owner)).statusCode).toBe(403);
    expect((await upload(a.id, b.tokens.owner, 'x.txt', Buffer.from('intrusion'))).statusCode).toBe(403);
    // A's document id through B's workspace path is not found, and is not deleted.
    const cross = await app.inject({
      method: 'DELETE',
      url: `/workspaces/${b.id}/knowledge-documents/${doc.json().id}`,
      headers: { authorization: `Bearer ${b.tokens.owner}` },
    });
    expect(cross.statusCode).toBe(404);
    expect((await list(a.id, a.tokens.owner)).json()).toHaveLength(1);

    expect(await documents.search(b.id, 'Zanzibar supplier discount')).toEqual([]);
    const hits = await documents.search(a.id, 'Zanzibar supplier discount');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ documentTitle: 'secret-a', ordinal: 0 });
  });

  it('retrieves relevant chunks only from ready documents and ranks the best match first', async () => {
    const ws = await workspaceWith(['owner']);
    const long = [
      'Shipping: orders ship from Pune within two business days.',
      'Returns: unworn items can be returned within thirty days for a refund.',
      'Wholesale: retailers need a minimum of fifty units per style.',
    ]
      .map((p) => `${p} ${'Filler sentence about the brand story. '.repeat(20)}`)
      .join('\n\n');
    const res = await upload(ws.id, ws.tokens.owner, 'handbook.md', Buffer.from(long));
    expect(res.json().chunkCount).toBe(3);

    const hits = await documents.search(ws.id, 'What is the wholesale minimum per style?');
    expect(hits[0].content).toContain('Wholesale: retailers need a minimum');
    expect(hits.length).toBeLessThanOrEqual(5);

    expect(await documents.search(ws.id, '!!! ?? --')).toEqual([]);
    // Operators and quotes in the question cannot break or widen the tsquery.
    expect(await documents.search(ws.id, "wholesale' | !refund & (")).not.toHaveLength(0);

    await db.client
      .update(merchantKnowledgeDocuments)
      .set({ status: 'failed' })
      .where(eq(merchantKnowledgeDocuments.id, res.json().id));
    expect(await documents.search(ws.id, 'wholesale minimum')).toEqual([]);
  });
});
