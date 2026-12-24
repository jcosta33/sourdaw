import { type ComponentProps } from 'react';

import { cn } from '#/utils/Styles/cn';

function Input({ className, type, onKeyDown, ...props }: ComponentProps<'input'>) {
    return (
        <input
            type={type}
            data-slot="input"
            className={cn(
                'daw-recess border border-transparent h-8 w-full min-w-0 rounded-sm px-3 py-1 text-sm text-text-primary transition-[color,box-shadow,border-color,filter] outline-none selection:bg-lit/30 selection:text-text-primary file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-text-tertiary disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50',
                'focus-visible:ring-1 focus-visible:ring-ring',
                'aria-invalid:ring-1 aria-invalid:ring-destructive/70',
                className
            )}
            {...props}
            onKeyDown={
                onKeyDown
                    ? (event) => {
                          if (event.key === 'Enter' && event.nativeEvent.isComposing) {
                              event.stopPropagation();
                              return;
                          }
                          onKeyDown(event);
                      }
                    : undefined
            }
        />
    );
}

export { Input };
