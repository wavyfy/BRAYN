/**
 * Shared look of text fields and selects. `border-control` is the border that must be seen to find the control
 * (WCAG 1.4.11, 3:1); `border` is only a decorative hairline.
 */
export const fieldClassName = [
  'rounded-md border border-control bg-surface text-sm text-foreground transition-colors',
  'placeholder:text-muted-foreground hover:border-muted-foreground',
  'focus-visible:border-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus',
  'aria-[invalid=true]:border-danger disabled:cursor-not-allowed disabled:opacity-50',
].join(' ');
