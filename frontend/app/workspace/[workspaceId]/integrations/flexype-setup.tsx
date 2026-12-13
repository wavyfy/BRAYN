'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { connectIntegration, disconnectIntegration, generateFlexyPeWebhookSecret } from '@/app/actions';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/dialog';
import { ErrorText } from '@/components/ui/alert';

export type FlexyPeWebhookSettings = {
  webhookUrl: string;
  webhookVersion: string;
  eventTypes: string[];
  secretConfigured: boolean;
};

export function FlexyPeConnect({ workspaceId }: { workspaceId: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();

  return (
    <div className="space-y-2">
      <Button
        size="sm"
        loading={pending}
        onClick={async () => {
          setPending(true);
          setError(null);
          try {
            await connectIntegration(workspaceId, 'flexype');
            router.refresh();
          } catch {
            setError('Could not connect FlexyPe.');
          } finally {
            setPending(false);
          }
        }}
      >
        Connect FlexyPe
      </Button>
      {error && <ErrorText>{error}</ErrorText>}
    </div>
  );
}

/** The secret is returned once, at generation; rotating it stops the old one immediately. */
export function FlexyPeSetup({ workspaceId, settings }: { workspaceId: string; settings: FlexyPeWebhookSettings }) {
  const [secret, setSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { confirm, dialog } = useConfirm();
  const router = useRouter();

  async function run(action: () => Promise<void>, failure: string) {
    setPending(true);
    setError(null);
    try {
      await action();
      router.refresh();
    } catch {
      setError(failure);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        In the FlexyPe dashboard, add an Abandoned Checkout webhook destination with this URL, version and secret. The FlexyPe
        store must be the Shopify store connected to this workspace.
      </p>
      <dl className="space-y-2 text-xs">
        {[
          ['Webhook URL', settings.webhookUrl],
          ['Version', settings.webhookVersion],
          ['Events', settings.eventTypes.join(', ')],
        ].map(([label, value]) => (
          <div key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="mt-0.5 break-all font-mono text-foreground">{value}</dd>
          </div>
        ))}
      </dl>

      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="secondary"
          disabled={pending}
          onClick={async () => {
            if (settings.secretConfigured && !(await confirm({ title: 'Generate a new webhook secret?', message: 'The current secret stops working immediately. Update it in FlexyPe.', confirmLabel: 'Generate new secret', tone: 'danger' }))) {
              return;
            }
            await run(async () => {
              const result = await generateFlexyPeWebhookSecret(workspaceId);
              setSecret(result.webhookSecret);
              setCopied(false);
            }, 'Could not generate a webhook secret.');
          }}
        >
          {settings.secretConfigured ? 'Rotate webhook secret' : 'Generate webhook secret'}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={pending}
          onClick={async () => {
            if (!(await confirm({ title: 'Disconnect FlexyPe?', message: 'BRAYN stops accepting FlexyPe webhooks. Data already received stays.', confirmLabel: 'Disconnect', tone: 'danger' }))) {
              return;
            }
            await run(async () => {
              await disconnectIntegration(workspaceId, 'flexype');
              setSecret(null);
            }, 'Could not disconnect.');
          }}
        >
          Disconnect
        </Button>
      </div>

      {secret && (
        <div className="space-y-1.5 rounded-md bg-subtle px-3 py-2">
          <p className="text-xs font-medium text-foreground">Paste this as the secret in FlexyPe. It is shown only once.</p>
          <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-surface p-2 text-xs text-foreground ring-1 ring-inset ring-border">{secret}</pre>
          <Button
            size="sm"
            variant="secondary"
            onClick={async () => {
              await navigator.clipboard.writeText(secret);
              setCopied(true);
            }}
          >
            {copied ? 'Copied' : 'Copy secret'}
          </Button>
        </div>
      )}
      {error && <ErrorText>{error}</ErrorText>}
      {dialog}
    </div>
  );
}
