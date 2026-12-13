'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { updateKnowledgeEntry } from '@/app/actions';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { ErrorText } from '@/components/ui/alert';
import { CheckIcon } from '@/components/ui/icons';

export function EditEntryForm({
  workspaceId,
  entryId,
  currentTitle,
  currentContent,
}: {
  workspaceId: string;
  entryId: string;
  currentTitle: string;
  currentContent: string;
}) {
  const [title, setTitle] = useState(currentTitle);
  const [content, setContent] = useState(currentContent);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const router = useRouter();

  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 3000);
    return () => clearTimeout(timer);
  }, [saved]);

  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        setPending(true);
        setError(null);
        setSaved(false);
        try {
          await updateKnowledgeEntry(workspaceId, entryId, { title, content });
          setSaved(true);
          router.refresh();
        } catch {
          setError('Could not save changes. Please try again.');
        } finally {
          setPending(false);
        }
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="entry-title">Title</Label>
        <Input id="entry-title" type="text" value={title} onChange={(e) => setTitle(e.target.value)} required />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="entry-content">Content</Label>
        <Textarea id="entry-content" rows={6} value={content} onChange={(e) => setContent(e.target.value)} required />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" loading={pending}>
          {pending ? 'Saving…' : 'Save changes'}
        </Button>
        <p role="status" className="flex items-center gap-1.5 text-[13px] text-success empty:hidden">
          {saved && (
            <>
              <CheckIcon className="h-3.5 w-3.5" /> Changes saved.
            </>
          )}
        </p>
      </div>
      {error && <ErrorText>{error}</ErrorText>}
    </form>
  );
}
