/**
 * Shared look of text fields and selects. `border-control` is the border that must be seen to find the control
 * (WCAG 1.4.11, 3:1); `border` is only a decorative hairline.
 */
export const fieldClassName = [
  'rounded-lg border border-control bg-surface text-sm text-foreground transition duration-150',
  'placeholder:text-muted-foreground hover:border-accent',
  'focus-visible:border-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus',
  'aria-[invalid=true]:border-danger aria-[invalid=true]:hover:border-danger aria-[invalid=true]:focus-visible:ring-danger',
  'disabled:cursor-not-allowed disabled:border-border disabled:bg-subtle disabled:text-muted-foreground disabled:hover:border-border',
].join(' ');
