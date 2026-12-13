'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { removeAiProviderKey, saveAiProviderKey, setAiProviderModel, testAiProviderKey } from '@/app/actions';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useConfirm } from '@/components/ui/dialog';
import { ErrorText } from '@/components/ui/alert';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { StatusBadge, type BadgeTone } from '@/components/ui/status-badge';
import { AI_ERROR_TEXT, type AiProviderStatus } from '@/lib/ai-provider';
import { formatDateTime } from '@/lib/format';

const STATUS_LABEL: Record<AiProviderStatus['status'], { label: string; tone: BadgeTone }> = {
  not_configured: { label: 'Not set up', tone: 'neutral' },
  active: { label: 'Active', tone: 'success' },
  invalid: { label: 'Key rejected', tone: 'danger' },
};

/**
 * Settings → AI provider (BYOK). Every member sees whether AI is on; owners and admins can test, save, replace,
 * change the model or remove the workspace's OpenAI key. The key is sent once and never shown again — only its
 * last four characters come back.
 */
export function AiProviderSettings({ workspaceId, status, canManage }: { workspaceId: string; status: AiProviderStatus | null; canManage: boolean }) {
  const router = useRouter();
  const { confirm, dialog } = useConfirm();
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState(status?.model ?? status?.supportedModels[0] ?? '');
  const [pending, setPending] = useState<null | 'test' | 'save' | 'model' | 'remove'>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  if (!status) {
    return (
      <Card className="px-5 py-4">
        <ErrorText>The AI provider status could not be loaded. Reload the page to try again.</ErrorText>
      </Card>
    );
  }

  const badge = STATUS_LABEL[status.status];
  const models = status.supportedModels;

  async function run(kind: NonNullable<typeof pending>, action: () => Promise<{ ok: true } | { ok: false; message: string }>, success: string) {
    setPending(kind);
    setError(null);
    setNotice(null);
    try {
      const result = await action();
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setNotice(success);
      if (kind !== 'test') {
        setApiKey('');
        router.refresh();
      }
    } catch {
      setError('Something went wrong. Try again in a moment.');
    } finally {
      setPending(null);
    }
  }

  const keyMissing = apiKey.trim().length === 0;

  return (
    <Card className="space-y-4 px-5 py-4">
      <dl className="grid grid-cols-2 gap-4 text-sm md:grid-cols-4">
        <div>
          <dt className="text-muted-foreground">Status</dt>
          <dd className="mt-1">
            <StatusBadge tone={badge.tone} dot>
              {badge.label}
            </StatusBadge>
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Provider</dt>
          <dd className="mt-0.5 text-foreground">OpenAI</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Model</dt>
          <dd className="mt-0.5 break-all text-foreground">{status.model ?? '—'}</dd>
        </div>
        {canManage && (
          <div>
            <dt className="text-muted-foreground">Key</dt>
            <dd className="mt-0.5 font-mono text-foreground">{status.keyHint ? `sk-…${status.keyHint}` : '—'}</dd>
          </div>
        )}
      </dl>

      {status.lastErrorCode && AI_ERROR_TEXT[status.lastErrorCode] && <ErrorText>{AI_ERROR_TEXT[status.lastErrorCode]}</ErrorText>}
      {status.configured && (
        <p className="text-[13px] text-muted-foreground">
          Last checked {formatDateTime(status.validatedAt)}
          {status.usage && ` · ${status.usage.requests} of ${status.usage.dailyRequestLimit} AI requests used today`}
        </p>
      )}

      {!canManage ? (
        <p className="text-[13px] text-muted-foreground">
          {status.configured ? 'This workspace uses its own OpenAI key.' : 'AI features are off until an owner or admin adds an OpenAI API key.'} Only owners and admins can change it.
        </p>
      ) : (
        <form
          className="space-y-3 border-t border-border pt-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!keyMissing) run('save', () => saveAiProviderKey(workspaceId, apiKey.trim(), model), status.configured ? 'Key replaced.' : 'Key saved. AI features are on.');
          }}
        >
          <div className="grid gap-3 md:grid-cols-[1fr_14rem]">
            <div className="space-y-1.5">
              <Label htmlFor="ai-api-key">{status.configured ? 'Replace OpenAI API key' : 'OpenAI API key'}</Label>
              <Input
                id="ai-api-key"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder="sk-…"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ai-model">Model</Label>
              <Select id="ai-model" className="w-full" value={model} onChange={(event) => setModel(event.target.value)}>
                {models.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </Select>
            </div>
          </div>
          <p className="text-[13px] text-muted-foreground">
            Your key is encrypted and used only for this workspace’s AI requests, billed to your OpenAI account. BRAYN never shows it again.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" loading={pending === 'save'} disabled={pending !== null || keyMissing}>
              {status.configured ? 'Replace key' : 'Save key'}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              loading={pending === 'test'}
              disabled={pending !== null || keyMissing}
              onClick={() => run('test', () => testAiProviderKey(workspaceId, apiKey.trim(), model), 'The key works with this model.')}
            >
              Test key
            </Button>
            {status.configured && model !== status.model && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                loading={pending === 'model'}
                disabled={pending !== null || !keyMissing}
                onClick={() => run('model', () => setAiProviderModel(workspaceId, model), 'Model changed.')}
              >
                Use this model
              </Button>
            )}
            {status.configured && (
              <Button
                type="button"
                size="sm"
                variant="danger"
                disabled={pending !== null}
                onClick={async () => {
                  if (
                    await confirm({
                      title: 'Remove the OpenAI key?',
                      message: 'AI features stop for everyone in this workspace until a new key is added. The key is deleted from BRAYN; it stays active in your OpenAI account.',
                      confirmLabel: 'Remove key',
                      tone: 'danger',
                    })
                  ) {
                    run('remove', async () => (await removeAiProviderKey(workspaceId), { ok: true }), 'Key removed. AI features are off.');
                  }
                }}
              >
                Remove key
              </Button>
            )}
          </div>
        </form>
      )}

      {error && <ErrorText>{error}</ErrorText>}
      {notice && (
        <p role="status" className="text-[13px] text-success">
          {notice}
        </p>
      )}
      {dialog}
    </Card>
  );
}
