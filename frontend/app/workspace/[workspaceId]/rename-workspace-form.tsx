'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { renameWorkspace } from '../../actions';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ErrorText } from '@/components/ui/alert';
import { CheckIcon } from '@/components/ui/icons';

export function RenameWorkspaceForm({ workspaceId, currentName }: { workspaceId: string; currentName: string }) {
  const [name, setName] = useState(currentName);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const router = useRouter();

  // The confirmation fades out on its own; it is a status message, not a permanent banner.
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 3000);
    return () => clearTimeout(timer);
  }, [saved]);

  return (
    <form
      className="flex flex-wrap items-end gap-3"
      onSubmit={async (e) => {
        e.preventDefault();
        setPending(true);
        setError(null);
        setSaved(false);
        try {
          await renameWorkspace(workspaceId, name);
          setSaved(true);
          router.refresh();
        } catch {
          setError('Could not rename the workspace. Please try again.');
        } finally {
          setPending(false);
        }
      }}
    >
      <div className="min-w-0 flex-1 space-y-1.5">
        <Label htmlFor="workspace-name">Workspace name</Label>
        <Input id="workspace-name" type="text" value={name} onChange={(e) => setName(e.target.value)} required />
      </div>
      <Button type="submit" variant="secondary" loading={pending}>
        {pending ? 'Saving…' : 'Save'}
      </Button>
      <p role="status" className="flex w-full items-center gap-1.5 text-[13px] text-success empty:hidden">
        {saved && (
          <>
            <CheckIcon className="h-3.5 w-3.5" /> Workspace name saved.
          </>
        )}
      </p>
      {error && <ErrorText className="w-full">{error}</ErrorText>}
    </form>
  );
}
