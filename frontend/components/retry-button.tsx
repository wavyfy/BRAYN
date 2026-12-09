'use client';

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { RefreshIcon } from '@/components/ui/icons';

/** Re-fetches the current route's server data, which is what "Try again" means when the failure happened on the server. */
export function RetryButton() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <Button size="sm" loading={pending} onClick={() => startTransition(() => router.refresh())}>
      {!pending && <RefreshIcon />}
      {pending ? 'Trying again…' : 'Try again'}
    </Button>
  );
}
