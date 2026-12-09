import { type ButtonHTMLAttributes, forwardRef } from 'react';
import { cn } from '@/lib/utils';

export const buttonVariantClasses = {
  primary: 'bg-primary text-primary-foreground shadow-sm hover:bg-primary/90 active:bg-primary/80',
  secondary:
    'border border-border-strong bg-surface text-foreground shadow-panel hover:border-accent/50 hover:bg-accent-soft active:bg-accent-soft/70',
  ghost: 'text-muted-foreground hover:bg-accent-soft hover:text-foreground active:bg-accent-soft/70',
  danger: 'border border-danger/30 bg-surface text-danger hover:border-danger/60 hover:bg-danger/[0.06] active:bg-danger/10',
} as const;

export const buttonSizeClasses = {
  default: 'h-8 gap-1.5 px-3 text-[13px] max-md:h-11',
  sm: 'h-7 gap-1 px-2.5 text-xs max-md:h-11',
} as const;

export type ButtonVariant = keyof typeof buttonVariantClasses;
export type ButtonSize = keyof typeof buttonSizeClasses;

/** Shared class builder so non-`<button>` elements (e.g. a `<Link>` styled as a button) can match exactly. */
export function buttonClassName(variant: ButtonVariant = 'primary', size: ButtonSize = 'default', className?: string) {
  return cn(
    'inline-flex shrink-0 cursor-pointer items-center justify-center whitespace-nowrap rounded-lg font-medium transition duration-150 active:translate-y-px',
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-1 focus-visible:ring-offset-surface',
    'disabled:pointer-events-none disabled:opacity-50 aria-busy:cursor-progress',
    buttonVariantClasses[variant],
    buttonSizeClasses[size],
    className,
  );
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** A request is in flight: shows a spinner, blocks clicks and announces the busy state. Keep the label; it is not replaced. */
  loading?: boolean;
};

function Spinner() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" fill="none" className="h-3.5 w-3.5 animate-spin" stroke="currentColor" strokeWidth={3}>
      <circle cx="12" cy="12" r="9" opacity="0.25" />
      <path d="M21 12a9 9 0 0 0-9-9" strokeLinecap="round" />
    </svg>
  );
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = 'primary', size = 'default', loading = false, disabled, children, ...props }, ref) => (
    <button
      ref={ref}
      className={buttonClassName(variant, size, className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...props}
    >
      {loading && <Spinner />}
      {children}
    </button>
  ),
);
Button.displayName = 'Button';
