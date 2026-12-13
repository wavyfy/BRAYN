import Link from 'next/link';
import type { ReactNode } from 'react';

/**
 * The top bar of every page on the canvas: title, one line of context, and
 * page-level actions. The workspace shell owns navigation, so a back-link is
 * only for genuinely nested pages (e.g. an automation's detail).
 */
export function PageHeader({
  title,
  backHref,
  backLabel,
  description,
  actions,
}: {
  title: string;
  backHref?: string;
  backLabel?: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="px-6 pb-6 pt-8 lg:px-8">
      <div className="mx-auto max-w-[1200px]">
        {backHref && (
          <Link href={backHref} className="mb-2 inline-flex min-h-6 items-center text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
            &larr; {backLabel}
          </Link>
        )}
        <div className="flex min-h-9 flex-wrap items-end justify-between gap-x-4 gap-y-3">
          <div className="min-w-0">
            <h1 className="font-display text-[28px] font-medium leading-9 tracking-[-0.01em] text-foreground [overflow-wrap:anywhere]">{title}</h1>
            {description && <p className="mt-1 max-w-2xl text-[13px] leading-5 text-muted-foreground">{description}</p>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </div>
      </div>
    </header>
  );
}

/** Standard padded content region under a PageHeader. */
export function PageBody({ className = '', children }: { className?: string; children: ReactNode }) {
  return (
    <div className="px-6 pb-10 pt-2 lg:px-8">
      <div className={`mx-auto max-w-[1200px] ${className}`}>{children}</div>
    </div>
  );
}
