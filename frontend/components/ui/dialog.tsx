'use client';

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Button } from './button';

/**
 * Modal dialog on the native `<dialog>` element: the browser traps focus, inerts the page behind it and labels it for
 * assistive tech. Mount it only while open. Escape and a backdrop click call `onClose` unless `busy`, so an in-flight
 * request cannot be dismissed. Focus returns to whatever opened it. The `open`-attribute branch is for environments
 * without `showModal` (jsdom).
 */
export function Dialog({
  title,
  onClose,
  busy = false,
  className,
  children,
}: {
  title: string;
  onClose: () => void;
  busy?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const dismiss = () => {
    if (!busy) onClose();
  };

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const opener = document.activeElement as HTMLElement | null;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = overflow;
      if (typeof dialog.close === 'function' && dialog.open) dialog.close();
      opener?.focus?.();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      className={cn(
        'm-auto w-[calc(100%-2rem)] max-w-md rounded-xl border border-border bg-surface p-5 text-foreground shadow-raised backdrop:bg-foreground/30',
        className,
      )}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        dismiss();
      }}
      onClick={(event) => {
        if (event.target === ref.current) dismiss();
      }}
    >
      <h2 id={titleId} className="text-base font-semibold text-foreground">
        {title}
      </h2>
      {children}
    </dialog>
  );
}

export type ConfirmOptions = {
  title: string;
  message: ReactNode;
  confirmLabel: string;
  /** `danger` for anything destructive or that breaks an existing credential. */
  tone?: 'default' | 'danger';
};

/**
 * Promise-based replacement for `window.confirm`: `if (!(await confirm({...}))) return;`. Render `dialog` once in the
 * component. Cancel is the first focusable control, so Enter on open never confirms by accident.
 */
export function useConfirm() {
  const [request, setRequest] = useState<
    (ConfirmOptions & { resolve: (ok: boolean) => void }) | null
  >(null);

  const confirm = useCallback(
    (options: ConfirmOptions) =>
      new Promise<boolean>((resolve) => setRequest({ ...options, resolve })),
    [],
  );

  const settle = (ok: boolean) => {
    request?.resolve(ok);
    setRequest(null);
  };

  const dialog = request && (
    <Dialog title={request.title} onClose={() => settle(false)}>
      <div className="mt-2 text-[13px] leading-relaxed text-muted-foreground">
        {request.message}
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <Button type="button" variant="secondary" size="sm" onClick={() => settle(false)}>
          Cancel
        </Button>
        <Button
          type="button"
          variant={request.tone === 'danger' ? 'danger' : 'primary'}
          size="sm"
          onClick={() => settle(true)}
        >
          {request.confirmLabel}
        </Button>
      </div>
    </Dialog>
  );

  return { confirm, dialog };
}
