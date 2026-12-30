import type { ButtonHTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

/** The name in a row or tile that can be clicked as a whole: the keyboard's way to it. Its click bubbles up to the row's onClick. */
export function RowButton({ className, ...props }: Readonly<ButtonHTMLAttributes<HTMLButtonElement>>) {
  return (
    <button
      type="button"
      className={cn('truncate cursor-pointer rounded-xs text-left focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring', className)}
      {...props}
    />
  );
}
