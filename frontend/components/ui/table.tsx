import { type HTMLAttributes, type TableHTMLAttributes, type ThHTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

/** Data table. Scrolls sideways inside its card instead of being clipped on narrow screens. */
export function Table({ className, ...props }: TableHTMLAttributes<HTMLTableElement>) {
  return (
    <div className="overflow-x-auto">
      <table className={cn('w-full text-left text-[13px]', className)} {...props} />
    </div>
  );
}

export function TableHead({ className, ...props }: HTMLAttributes<HTMLTableSectionElement>) {
  return (
    <thead
      className={cn('border-b border-border bg-subtle text-[11px] uppercase tracking-[0.06em] text-muted-foreground', className)}
      {...props}
    />
  );
}

export function TableBody({ className, ...props }: HTMLAttributes<HTMLTableSectionElement>) {
  return <tbody className={cn('divide-y divide-border', className)} {...props} />;
}

export function Th({ className, ...props }: ThHTMLAttributes<HTMLTableCellElement>) {
  return <th scope="col" className={cn('px-4 py-2 font-medium', className)} {...props} />;
}
