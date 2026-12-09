import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** An honest "nothing here yet" — what's missing, and the one action that fixes it. Never fabricated content. */
export function EmptyState({ title, message, action, icon, className }: { title?: string; message: string; action?: ReactNode; icon?: ReactNode; className?: string }) {
  return (
    <div className={cn('flex flex-col items-center gap-2 px-6 py-12 text-center', className)}>
      {icon && (
        <span aria-hidden className="mb-1 flex h-11 w-11 items-center justify-center rounded-full bg-accent-soft text-accent ring-1 ring-inset ring-accent/20 [&>svg]:h-5 [&>svg]:w-5">
          {icon}
        </span>
      )}
      {title && <p className="font-display text-lg text-foreground">{title}</p>}
      <p className="max-w-sm text-[13px] text-muted-foreground">{message}</p>
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}
