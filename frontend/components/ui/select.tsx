import { type SelectHTMLAttributes, forwardRef } from 'react';
import { cn } from '@/lib/utils';
import { fieldClassName } from './field';

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(
  ({ className, ...props }, ref) => (
    <select
      ref={ref}
      className={cn(
        fieldClassName,
        'h-8 px-2 max-md:h-11',
        className,
      )}
      {...props}
    />
  ),
);
Select.displayName = 'Select';
