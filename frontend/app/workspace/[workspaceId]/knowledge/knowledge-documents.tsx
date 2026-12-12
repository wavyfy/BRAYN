'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { deleteKnowledgeDocument, uploadKnowledgeDocument, type KnowledgeDocument } from '@/app/actions';
import { Button } from '@/components/ui/button';
import { ErrorText } from '@/components/ui/alert';
import { useConfirm } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { StatusBadge, type BadgeTone } from '@/components/ui/status-badge';
import { formatDateTime, formatRelative } from '@/lib/format';

export const ACCEPTED_EXTENSIONS = '.pdf,.docx,.txt,.md,.markdown';
// shortcut: stays under Next's default 1 MB server-action body limit; raise when Phase 2 decides the upload transport.
const MAX_BYTES = 1_000_000;

const FAILURE_TEXT: Record<string, string> = {
  unsupported_type: 'This file type is not supported.',
  too_large: 'The document has too many pages (limit 500).',
  empty_text: 'No readable text was found. Scanned PDFs (images of text) are not supported yet.',
  parse_failed: 'The file could not be read. It may be damaged or not a real PDF, DOCX or UTF-8 text file.',
  encrypted: 'The PDF is password-protected. Remove the password and upload it again.',
  too_much_text: 'The document has more than 500,000 characters of text. Split it into smaller files.',
  timeout: 'Processing took too long. Try a smaller file.',
  interrupted: 'Processing was interrupted.',
};

const statusTone: Record<KnowledgeDocument['status'], BadgeTone> = { ready: 'success', processing: 'info', failed: 'danger' };
const statusLabel: Record<KnowledgeDocument['status'], string> = { ready: 'Ready', processing: 'Processing', failed: 'Failed' };

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function UploadDocumentForm({ workspaceId }: { workspaceId: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const router = useRouter();

  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        const file = inputRef.current?.files?.[0];
        setError(null);
        setNotice(null);
        if (!file) return setError('Choose a file to upload.');
        if (!ACCEPTED_EXTENSIONS.split(',').some((ext) => file.name.toLowerCase().endsWith(ext))) return setError('Choose a PDF, DOCX, TXT or Markdown file.');
        if (file.size > MAX_BYTES) return setError('The file is larger than the 1 MB limit.');
        setPending(true);
        try {
          const formData = new FormData();
          formData.append('file', file);
          const result = await uploadKnowledgeDocument(workspaceId, formData);
          if (!result.ok) {
            setError(result.message);
          } else {
            setNotice(
              result.document.status === 'ready'
                ? `“${result.document.title}” is ready for Ask BRAYN.`
                : `“${result.document.title}” could not be processed — see the list for why.`,
            );
            if (inputRef.current) inputRef.current.value = '';
            router.refresh();
          }
        } catch {
          setError('Could not upload this file. Please try again.');
        } finally {
          setPending(false);
        }
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="knowledge-file">File</Label>
        <input
          ref={inputRef}
          id="knowledge-file"
          name="file"
          type="file"
          accept={ACCEPTED_EXTENSIONS}
          required
          disabled={pending}
          className="block w-full cursor-pointer rounded-lg border border-border bg-surface text-[13px] text-foreground file:mr-3 file:cursor-pointer file:border-0 file:border-r file:border-border file:bg-subtle file:px-3 file:py-2 file:text-[13px] file:font-medium file:text-foreground hover:file:bg-accent-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-60"
        />
        <p className="text-xs text-muted-foreground">PDF, DOCX, TXT or Markdown · up to 1 MB. Only the extracted text is kept; the file itself is not stored.</p>
      </div>
      <Button type="submit" loading={pending}>
        {pending ? 'Processing…' : 'Upload document'}
      </Button>
      {error && <ErrorText>{error}</ErrorText>}
      {notice && (
        <p role="status" className="text-[13px] text-muted-foreground">
          {notice}
        </p>
      )}
    </form>
  );
}

export function KnowledgeDocumentList({
  workspaceId,
  documents,
  canManage,
}: {
  workspaceId: string;
  documents: KnowledgeDocument[];
  canManage: boolean;
}) {
  const { confirm, dialog } = useConfirm();
  const [deleting, setDeleting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();

  const remove = async (doc: KnowledgeDocument) => {
    const ok = await confirm({
      title: 'Delete document?',
      message: `“${doc.title}” and its extracted text will be removed. Ask BRAYN will stop using it immediately. This cannot be undone.`,
      confirmLabel: 'Delete document',
      tone: 'danger',
    });
    if (!ok) return;
    setDeleting(doc.id);
    setError(null);
    try {
      await deleteKnowledgeDocument(workspaceId, doc.id);
      router.refresh();
    } catch {
      setError('Could not delete this document. Please try again.');
    } finally {
      setDeleting(null);
    }
  };

  return (
    <>
      {dialog}
      {error && <ErrorText className="mt-3">{error}</ErrorText>}
      <ul className="mt-4 divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface shadow-panel">
        {documents.map((doc) => (
          <li key={doc.id} className="flex flex-wrap items-start justify-between gap-3 px-5 py-4">
            <div className="min-w-0 flex-1">
              <p className="font-medium text-foreground [overflow-wrap:anywhere]">{doc.title}</p>
              <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                <span className="uppercase">{doc.fileType}</span>
                <span aria-hidden>·</span>
                <span className="tabular-nums">{formatBytes(doc.sizeBytes)}</span>
                {doc.status === 'ready' && doc.chunkCount !== null && (
                  <>
                    <span aria-hidden>·</span>
                    <span className="tabular-nums">
                      {doc.chunkCount} {doc.chunkCount === 1 ? 'section' : 'sections'}
                    </span>
                  </>
                )}
                <span aria-hidden>·</span>
                <span title={formatDateTime(doc.createdAt)}>Uploaded {formatRelative(doc.createdAt)}</span>
              </p>
              {doc.status === 'failed' && (
                <p className="mt-1.5 text-[13px] text-danger">
                  {FAILURE_TEXT[doc.failureReason ?? ''] ?? 'Processing failed.'}
                  {canManage && ' Upload the file again to retry.'}
                </p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <StatusBadge tone={statusTone[doc.status]} dot>
                {statusLabel[doc.status]}
              </StatusBadge>
              {canManage && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => remove(doc)}
                  loading={deleting === doc.id}
                  disabled={deleting !== null}
                  aria-label={`Delete ${doc.title}`}
                >
                  Delete
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}
