import { type ComponentProps } from 'react';

import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

/** The size, text and disabled look of a field that stands as a box, whatever its surface. */
const BOXED_FIELD =
    'h-8 w-full min-w-0 rounded-sm px-[13px] py-[5px] text-sm text-text-primary transition-[color,box-shadow,border-color,filter] outline-none selection:bg-lit/30 selection:text-text-primary file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-text-tertiary disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50';
const BOXED_FIELD_STATES = [
    'focus-visible:ring-1 focus-visible:ring-ring',
    'aria-invalid:ring-1 aria-invalid:ring-destructive/70',
];

/** A field standing in its own recess. */
const RECESSED_FIELD = [
    'daw-recess h-8 w-full min-w-0 rounded-sm px-[13px] py-[5px] text-sm text-text-primary transition-[color,box-shadow,border-color,filter] outline-none selection:bg-lit/30 selection:text-text-primary file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-text-tertiary disabled:pointer-events-none disabled:cursor-not-allowed disabled:text-text-secondary forced-colors:disabled:text-[GrayText]',
    FORCED_EDGE_CLASS_NAME,
    'focus-visible:ring-1 focus-visible:ring-ring',
    'aria-invalid:ring-1 aria-invalid:ring-destructive/70',
];

const inputVariants = cva('', {
    variants: {
        variant: {
            default: RECESSED_FIELD,
            /** The one field of a prompt. */
            question: [...RECESSED_FIELD, 'h-[30px] px-[9px] py-0'],
            /**
             * For a field already inside a recess: no second floor, only a resting line. The line is an inset ring,
             * so the field keeps the default's size and text position.
             */
            flat: [
                BOXED_FIELD,
                'bg-transparent inset-ring-1 inset-ring-(--color-edge-sheet)',
                ...BOXED_FIELD_STATES,
                FORCED_EDGE_CLASS_NAME,
            ],
            /** Text edited in place: the parent supplies the surface, so only focus and invalid draw a line. */
            inline: [
                'h-full min-h-5 w-full min-w-0 border-b border-transparent bg-transparent p-0 text-[11px] text-inherit outline-none selection:bg-lit/30 selection:text-text-primary placeholder:text-text-tertiary disabled:pointer-events-none disabled:cursor-not-allowed disabled:text-text-secondary forced-colors:disabled:text-[GrayText]',
                'focus-visible:not-aria-invalid:border-ring',
                // Forced colours paint the transparent border at rest too, so focus needs a mark of its own.
                'focus-visible:daw-forced-focus',
                // Focus doubles the red line with an inset shadow, which moves no text and no parent can clip.
                'aria-invalid:border-destructive focus-visible:aria-invalid:shadow-[inset_0_-1px_0_var(--color-destructive)]',
            ],
        },
    },
    defaultVariants: {
        variant: 'default',
    },
});

function Input({
    className,
    variant,
    type,
    onKeyDown,
    ...props
}: ComponentProps<'input'> & VariantProps<typeof inputVariants>) {
    return (
        <input
            type={type}
            data-slot="input"
            className={cn(inputVariants({ variant }), className)}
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
