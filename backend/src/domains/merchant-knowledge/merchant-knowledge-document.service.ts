import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema';
import { and, desc, eq, or, lt, sql } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.service';
import { merchantKnowledgeChunks, merchantKnowledgeDocuments } from '../../database/schema/merchant-knowledge-documents';
import { ConflictError, NotFoundError, ServiceUnavailableError, ValidationError } from '../../common/errors/app-error';
import { chunkText, detectFileType, extractText } from './knowledge-document-parser';

/** A `processing` row older than this was interrupted (process restart mid-parse); it may be retried. */
const STALE_PROCESSING_MS = 2 * 60 * 1000;
const MAX_SEARCH_RESULTS = 5;
const MAX_QUERY_TERMS = 24;
// shortcut: one parse per API instance, because the parser's memory watchdog reads whole-process RSS; move parsing to a queue when uploads need more.
const MAX_CONCURRENT_PARSES = 1;

export type KnowledgeDocument = typeof merchantKnowledgeDocuments.$inferSelect;
export type KnowledgeChunkHit = { documentId: string; documentTitle: string; ordinal: number; content: string };

function publicView(doc: KnowledgeDocument, now = Date.now()) {
  const interrupted = doc.status === 'processing' && now - doc.updatedAt.getTime() > STALE_PROCESSING_MS;
  return {
    id: doc.id,
    title: doc.title,
    fileName: doc.fileName,
    fileType: doc.fileType,
    sizeBytes: doc.sizeBytes,
    status: interrupted ? ('failed' as const) : doc.status,
    failureReason: interrupted ? 'interrupted' : doc.failureReason,
    characterCount: doc.characterCount,
    chunkCount: doc.chunkCount,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/** Strip any path and control characters from a client-supplied file name; keep it short and printable. */
export function sanitizeFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  const clean = base.replace(/[\u0000-\u001F\u007F<>:"|?*]/g, '').trim().slice(0, 200);
  return clean || 'document';
}

/**
 * Uploaded knowledge documents (doc13 knowledge source "uploaded documents"). Extract, then discard:
 * the file's bytes live only for the duration of the request. Processing is synchronous in the
 * request (bounded by the parser's worker timeout) — no queue/worker infrastructure is introduced.
 */
@Injectable()
export class MerchantKnowledgeDocumentService {
  private parsing = 0;

  constructor(
    private readonly database: DatabaseService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  assertEnabled(): void {
    if (!this.isEnabled()) throw new NotFoundError('Knowledge documents are not enabled.');
  }

  private isEnabled(): boolean {
    return this.config.get('BRAYN_KNOWLEDGE_DOCUMENTS_ENABLED', { infer: true }) === 'true';
  }

  async upload(workspaceId: string, uploadedByUserId: string | undefined, rawFileName: string, data: Buffer) {
    this.assertEnabled();
    const fileName = sanitizeFileName(rawFileName);
    const fileType = detectFileType(fileName, data);
    if (!fileType) {
      throw new ValidationError('Unsupported file. Upload a PDF, DOCX, TXT or Markdown (.md) file.');
    }
    const sha256 = createHash('sha256').update(data).digest('hex');
    const title = fileName.replace(/\.[^.]+$/, '') || fileName;
    // Checked and counted before the row is claimed, so a refused upload leaves nothing behind.
    if (this.parsing >= MAX_CONCURRENT_PARSES) {
      throw new ServiceUnavailableError('Too many documents are being processed. Try again in a moment.');
    }
    this.parsing++;
    let doc: KnowledgeDocument;
    let parsed: Awaited<ReturnType<typeof extractText>>;
    try {
      doc = await this.claim(workspaceId, { title, fileName, fileType, sizeBytes: data.length, sha256, uploadedByUserId });
      parsed = await extractText(fileType, data);
    } finally {
      this.parsing--;
    }
    if (!parsed.ok) {
      const [failed] = await this.database.client
        .update(merchantKnowledgeDocuments)
        .set({ status: 'failed', failureReason: parsed.reason, characterCount: null, chunkCount: null, updatedAt: new Date() })
        .where(and(eq(merchantKnowledgeDocuments.id, doc.id), eq(merchantKnowledgeDocuments.workspaceId, workspaceId)))
        .returning();
      return publicView(failed ?? doc);
    }

    const chunks = chunkText(parsed.text);
    const ready = await this.database.client.transaction(async (tx) => {
      // Lock the row: a concurrent delete either wins first (nothing to complete) or waits for us.
      const [locked] = await tx
        .select({ id: merchantKnowledgeDocuments.id })
        .from(merchantKnowledgeDocuments)
        .where(and(eq(merchantKnowledgeDocuments.id, doc.id), eq(merchantKnowledgeDocuments.workspaceId, workspaceId)))
        .for('update');
      if (!locked) return undefined;
      await tx.delete(merchantKnowledgeChunks).where(eq(merchantKnowledgeChunks.documentId, doc.id));
      await tx
        .insert(merchantKnowledgeChunks)
        .values(chunks.map((content, ordinal) => ({ workspaceId, documentId: doc.id, ordinal, content })));
      const [row] = await tx
        .update(merchantKnowledgeDocuments)
        .set({ status: 'ready', failureReason: null, characterCount: parsed.text.length, chunkCount: chunks.length, updatedAt: new Date() })
        .where(eq(merchantKnowledgeDocuments.id, doc.id))
        .returning();
      return row;
    });
    if (!ready) throw new NotFoundError('The document was deleted while it was being processed.');
    return publicView(ready);
  }

  /**
   * Creates the `processing` row, or atomically re-claims a failed/interrupted row for the same file
   * (retry = re-upload). A file that is already ready, or processing right now, is a conflict.
   */
  private async claim(
    workspaceId: string,
    values: { title: string; fileName: string; fileType: KnowledgeDocument['fileType']; sizeBytes: number; sha256: string; uploadedByUserId?: string },
  ): Promise<KnowledgeDocument> {
    const [inserted] = await this.database.client
      .insert(merchantKnowledgeDocuments)
      .values({ workspaceId, ...values, status: 'processing' })
      .onConflictDoNothing({ target: [merchantKnowledgeDocuments.workspaceId, merchantKnowledgeDocuments.sha256] })
      .returning();
    if (inserted) return inserted;

    const staleBefore = new Date(Date.now() - STALE_PROCESSING_MS);
    const [reclaimed] = await this.database.client
      .update(merchantKnowledgeDocuments)
      .set({ ...values, status: 'processing', failureReason: null, updatedAt: new Date() })
      .where(
        and(
          eq(merchantKnowledgeDocuments.workspaceId, workspaceId),
          eq(merchantKnowledgeDocuments.sha256, values.sha256),
          or(
            eq(merchantKnowledgeDocuments.status, 'failed'),
            and(eq(merchantKnowledgeDocuments.status, 'processing'), lt(merchantKnowledgeDocuments.updatedAt, staleBefore)),
          ),
        ),
      )
      .returning();
    if (reclaimed) return reclaimed;
    throw new ConflictError('This file has already been uploaded to this workspace.');
  }

  async list(workspaceId: string) {
    const rows = await this.database.client
      .select()
      .from(merchantKnowledgeDocuments)
      .where(eq(merchantKnowledgeDocuments.workspaceId, workspaceId))
      .orderBy(desc(merchantKnowledgeDocuments.createdAt));
    const now = Date.now();
    return rows.map((row) => publicView(row, now));
  }

  async delete(workspaceId: string, documentId: string): Promise<void> {
    const deleted = await this.database.client
      .delete(merchantKnowledgeDocuments)
      .where(and(eq(merchantKnowledgeDocuments.workspaceId, workspaceId), eq(merchantKnowledgeDocuments.id, documentId)))
      .returning({ id: merchantKnowledgeDocuments.id });
    if (deleted.length === 0) {
      throw new NotFoundError('No knowledge document with that id exists in this workspace.');
    }
  }

  /**
   * Full-text retrieval over ready documents' chunks in this workspace only. Query terms are reduced to
   * letters/digits before they reach to_tsquery, and passed as a bind parameter.
   */
  async search(workspaceId: string, query: string): Promise<KnowledgeChunkHit[]> {
    // Off: the tables may not exist yet, so the Analyst must not touch them.
    if (!this.isEnabled()) return [];
    const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])].slice(0, MAX_QUERY_TERMS);
    if (terms.length === 0) return [];
    const tsquery = terms.join(' | ');
    const result = await this.database.client.execute<{ document_id: string; title: string; ordinal: number; content: string }>(sql`
      select c.document_id, d.title, c.ordinal, c.content
      from ${merchantKnowledgeChunks} c
      join ${merchantKnowledgeDocuments} d on d.id = c.document_id and d.workspace_id = c.workspace_id
      where c.workspace_id = ${workspaceId}
        and d.status = 'ready'
        and c.search_vector @@ to_tsquery('simple', ${tsquery})
      order by ts_rank(c.search_vector, to_tsquery('simple', ${tsquery})) desc, c.document_id, c.ordinal
      limit ${MAX_SEARCH_RESULTS}
    `);
    return result.rows.map((row) => ({ documentId: row.document_id, documentTitle: row.title, ordinal: Number(row.ordinal), content: row.content }));
  }
}
