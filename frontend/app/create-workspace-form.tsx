'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { createWorkspace } from './actions';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ErrorText } from '@/components/ui/alert';
import { validateWorkspaceName, WORKSPACE_NAME_MAX } from '@/lib/workspace-name';

export function CreateWorkspaceForm() {
  const [name, setName] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const router = useRouter();

  return (
    <form
      className="space-y-3"
      noValidate
      onSubmit={async (e) => {
        e.preventDefault();
        const invalid = validateWorkspaceName(name);
        setFieldError(invalid);
        if (invalid) return;
        setPending(true);
        setError(null);
        try {
          const workspace = await createWorkspace(name.trim());
          router.push(`/workspace/${workspace.id}`);
        } catch {
          setError('Could not create the workspace. Please try again.');
          setPending(false);
        }
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="workspace-name">Workspace name</Label>
        <Input
          id="workspace-name"
          type="text"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            if (fieldError) setFieldError(null);
          }}
          placeholder="Acme Inc."
          maxLength={WORKSPACE_NAME_MAX + 50}
          autoComplete="organization"
          aria-invalid={fieldError ? true : undefined}
          aria-describedby={fieldError ? 'workspace-name-error' : 'workspace-name-hint'}
        />
        {fieldError ? (
          <ErrorText id="workspace-name-error">{fieldError}</ErrorText>
        ) : (
          <p id="workspace-name-hint" className="text-xs text-muted-foreground">
            Your store or company name. You become the owner and can rename it later in Settings.
          </p>
        )}
      </div>
      <Button type="submit" loading={pending} className="w-full">
        {pending ? 'Creating…' : 'Create workspace'}
      </Button>
      {error && <ErrorText role="alert">{error}</ErrorText>}
    </form>
  );
}
