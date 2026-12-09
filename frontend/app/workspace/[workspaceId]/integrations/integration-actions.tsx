'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { disconnectIntegration, startIntegrationImport } from '@/app/actions';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/dialog';
import { ErrorText } from '@/components/ui/alert';
import { cn } from '@/lib/utils';

export type ImportRun = {
  status: 'running' | 'succeeded' | 'failed' | 'partial';
  recordsImported: number;
  recordsFailed: number;
  error: string | null;
  startedAt: string;
  completedAt: string | null;
};

const IMPORT_POLL_MS = 3000;

const records = (count: number) => `${count} ${count === 1 ? 'record' : 'records'}`;

/**
 * Plain guidance from status and counts only. The run's `error` text is not shown: the backend can store raw exception
 * messages there. A partial run carries no reason and no list of failed records.
 */
function importGuidance({ status, recordsImported, recordsFailed }: ImportRun): { title: string; detail: string } {
  const counts = `${records(recordsImported)} imported${recordsFailed > 0 ? `, ${recordsFailed} failed` : ''}.`;
  if (status === 'running') return { title: 'Import in progress…', detail: counts };
  if (status === 'succeeded') return { title: 'Import succeeded', detail: counts };
  if (status === 'partial') {
    return {
      title: 'Import finished with problems',
      detail: `${counts} Some store data may be missing in BRAYN. BRAYN does not report which records failed or why. You can start the import again. If records still fail, some data is still missing.`,
    };
  }
  return {
    title: 'Import failed',
    detail: `${counts} The import stopped before finishing, so store data may be missing in BRAYN. Check that your store is available, then start the import again.`,
  };
}

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString() : '—';
}

/** Connected-state controls: start import, show import/sync status and errors, disconnect. */
export function IntegrationActions({
  workspaceId,
  provider,
  providerLabel,
  status,
  lastSyncedAt,
  lastSyncError,
  latestImport,
}: {
  workspaceId: string;
  provider: string;
  providerLabel: string;
  status: string;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  latestImport: ImportRun | null;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  const { confirm, dialog } = useConfirm();

  async function run(action: () => Promise<unknown>, failureMessage: string) {
    setPending(true);
    setError(null);
    try {
      await action();
      router.refresh();
    } catch {
      setError(failureMessage);
    } finally {
      setPending(false);
    }
  }

  const importRunning = latestImport?.status === 'running';
  const guidance = latestImport ? importGuidance(latestImport) : null;
  const needsAttention = latestImport?.status === 'partial' || latestImport?.status === 'failed';

  // The import runs server-side after the start request returns; re-fetch until the run leaves `running` so progress and the final state show without a manual reload.
  useEffect(() => {
    if (!importRunning) return;
    const timer = setInterval(() => router.refresh(), IMPORT_POLL_MS);
    return () => clearInterval(timer);
  }, [importRunning, router]);

  return (
    <div className="space-y-3">
      <dl className="grid grid-cols-2 gap-4 text-sm">
        <div>
          <dt className="text-muted-foreground">Last synced</dt>
          <dd className="mt-0.5 text-foreground">{formatDate(lastSyncedAt)}</dd>
        </div>
      </dl>
      {lastSyncError && <ErrorText>The last sync with {providerLabel} did not finish. Store data in BRAYN may be out of date.</ErrorText>}

      {guidance && (
        <div className={cn('rounded-md px-3 py-2 text-sm', needsAttention ? 'bg-warning/[0.07] ring-1 ring-inset ring-warning/30' : 'bg-subtle')}>
          <p className="font-medium text-foreground">{guidance.title}</p>
          <p className={needsAttention ? 'text-foreground' : 'text-muted-foreground'}>{guidance.detail}</p>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={pending || importRunning || status === 'syncing'}
          onClick={() => run(() => startIntegrationImport(workspaceId, provider), 'Could not start the import.')}
        >
          {importRunning ? 'Import running…' : 'Start import'}
        </Button>
        <Button
          size="sm"
          variant="danger"
          disabled={pending}
          onClick={async () => {
            if (await confirm({ title: `Disconnect ${providerLabel}?`, message: "You'll need to re-enter credentials to reconnect.", confirmLabel: 'Disconnect', tone: 'danger' })) {
              run(() => disconnectIntegration(workspaceId, provider), 'Could not disconnect.');
            }
          }}
        >
          Disconnect
        </Button>
      </div>
      {error && <ErrorText>{error}</ErrorText>}
    {dialog}
    </div>
  );
}
