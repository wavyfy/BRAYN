import { sql } from 'drizzle-orm';
import { customType, index, integer, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { id, timestamps, workspaceId } from './columns';
import { workspaces } from './workspaces';

const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });

/**
 * Merchant-uploaded knowledge documents (doc13 "uploaded documents" knowledge source; doc19 Phase 10
 * "Upload/input flow, Processing"). Approved storage decision: extract, then discard — the uploaded
 * file's bytes are never stored (doc29 §12: binary data should not be stored in PostgreSQL; R2 object
 * storage is deferred). Only metadata, the processing outcome and the extracted text chunks are kept, so
 * a retry is a re-upload of the same file (matched by sha256).
 *
 * Uploaded documents are always background *knowledge*, never *policy*: a policy constrains AI and
 * automation, and an arbitrary uploaded file must not gain that authority without a merchant-authored
 * policy entry.
 */
export const merchantKnowledgeDocuments = pgTable(
  'merchant_knowledge_documents',
  {
    id: id(),
    workspaceId: workspaceId().references(() => workspaces.id),
    title: text('title').notNull(),
    fileName: text('file_name').notNull(),
    fileType: text('file_type', { enum: ['pdf', 'docx', 'txt', 'md'] }).notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: text('sha256').notNull(),
    status: text('status', { enum: ['processing', 'ready', 'failed'] }).notNull(),
    failureReason: text('failure_reason'),
    characterCount: integer('character_count'),
    chunkCount: integer('chunk_count'),
    uploadedByUserId: uuid('uploaded_by_user_id'),
    ...timestamps(),
  },
  (t) => [uniqueIndex('merchant_knowledge_documents_workspace_sha_uq').on(t.workspaceId, t.sha256)],
);

/** Retrieval units of a ready document. Deleted with their document (ON DELETE CASCADE). */
export const merchantKnowledgeChunks = pgTable(
  'merchant_knowledge_chunks',
  {
    id: id(),
    workspaceId: workspaceId().references(() => workspaces.id),
    documentId: uuid('document_id')
      .notNull()
      .references(() => merchantKnowledgeDocuments.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    content: text('content').notNull(),
    searchVector: tsvector('search_vector').generatedAlwaysAs(sql`to_tsvector('simple', content)`),
    ...timestamps(),
  },
  (t) => [
    index('merchant_knowledge_chunks_workspace_idx').on(t.workspaceId, t.documentId),
    index('merchant_knowledge_chunks_search_idx').using('gin', t.searchVector),
  ],
);
