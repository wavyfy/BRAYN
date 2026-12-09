'use client';

import { useSyncExternalStore, type ComponentProps } from 'react';
import { UserButton } from '@clerk/nextjs';
import { cn } from '@/lib/utils';

const subscribe = () => () => {};

/**
 * Clerk's widgets render only once clerk-js has loaded (`clerk.loaded`): never on the server, but already on the
 * client's first render whenever clerk-js finishes loading before React hydrates that part of the page. The server
 * HTML then lacks the container the client expects, and React reports hydration error #418 (a race that exists
 * whenever the script wins). `useSyncExternalStore` returns `false` on the server and during hydration, then `true`,
 * so both renders agree and the widget mounts right after hydration.
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
}

/** The account menu (Clerk `UserButton`). `placeholderClassName` reserves its space until it can render. */
export function AccountMenu({ placeholderClassName, ...props }: ComponentProps<typeof UserButton> & { placeholderClassName?: string }) {
  const hydrated = useHydrated();
  return hydrated ? <UserButton {...props} /> : <span aria-hidden className={cn('block', placeholderClassName)} />;
}
