import { type ComponentProps } from 'react';

import { cn } from '#/utils/Styles/cn';

const INPUT_VARIANT_CLASS_NAMES = {
    default: [
        'daw-inset-surface h-8 w-full min-w-0 rounded-sm px-3 py-1 text-sm text-text-primary transition-[color,box-shadow,border-color,filter] outline-none selection:bg-lit/30 selection:text-text-primary file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-text-tertiary disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50',
        'focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring',
        'aria-invalid:border-destructive/70 aria-invalid:ring-1 aria-invalid:ring-destructive/20',
    ],
    /** Text edited in place: the parent supplies the surface, so only focus and invalid draw a line. */
    inline: [
        'h-full min-h-5 w-full min-w-0 border-b border-transparent bg-transparent p-0 text-[11px] text-inherit outline-none selection:bg-lit/30 selection:text-text-primary placeholder:text-text-tertiary disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50',
        'focus-visible:not-aria-invalid:border-current',
        // Focus doubles the red line with an inset shadow, which moves no text and no parent can clip.
        'aria-invalid:border-destructive focus-visible:aria-invalid:shadow-[inset_0_-1px_0_var(--color-destructive)]',
    ],
};

function Input({
    className,
    variant = 'default',
    type,
    onKeyDown,
    ...props
}: ComponentProps<'input'> & { variant?: keyof typeof INPUT_VARIANT_CLASS_NAMES }) {
    return (
        <input
            type={type}
            data-slot="input"
            className={cn(INPUT_VARIANT_CLASS_NAMES[variant], className)}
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
