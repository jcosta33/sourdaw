import { type ComponentProps } from 'react';

import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';

import { cn } from '#/utils/Styles/cn';

/** The key states every recessed variant shares: held, pressed, checked and selected all read as on. */
const KEY_SURFACE =
    'daw-key hover:daw-key-hover active:daw-key-on aria-pressed:daw-key-on aria-checked:daw-key-on aria-selected:daw-key-on';
const ON_TEXT =
    'active:text-text-primary aria-pressed:text-text-primary aria-checked:text-text-primary aria-selected:text-text-primary';
const ON_SURFACE = 'active:daw-key-on aria-pressed:daw-key-on aria-checked:daw-key-on aria-selected:daw-key-on';
const NEUTRAL_KEY = `text-text-primary ${KEY_SURFACE} ${ON_TEXT}`;
const ON_LABEL =
    'active:text-key-label aria-pressed:text-key-label aria-checked:text-key-label aria-selected:text-key-label';
const DANGER_KEY = `text-state-danger [--key-light:var(--color-state-danger)] ${KEY_SURFACE} ${ON_LABEL}`;
const FLAT = `text-text-secondary hover:bg-accent hover:text-text-primary ${ON_SURFACE} ${ON_TEXT}`;

const buttonVariants = cva(
    'inline-flex shrink-0 items-center justify-center gap-2 font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow] duration-fast cursor-pointer outline-none disabled:pointer-events-none disabled:opacity-50 focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-offset-0 [&_svg]:pointer-events-none [&_svg]:shrink-0 select-none',
    {
        variants: {
            variant: {
                default: NEUTRAL_KEY,
                primary:
                    'bg-primary daw-brass text-primary-foreground active:daw-brass-pressed disabled:border-border-soft disabled:bg-surface-inset disabled:bg-none disabled:text-text-secondary disabled:opacity-100 disabled:shadow-none',
                destructive: DANGER_KEY,
                outline: `border border-border-soft ${FLAT}`,
                secondary: NEUTRAL_KEY,
                ghost: `border border-transparent ${FLAT}`,
                link: 'text-accent-cyan underline-offset-4 hover:underline',

                // --- DAW Specific Custom Variants ---
                surface: NEUTRAL_KEY,
                transport: `text-text-secondary hover:text-text-primary ${KEY_SURFACE} ${ON_TEXT}`,
                danger: DANGER_KEY,
                bare: '',
            },
            size: {
                default: 'h-8 px-3 text-xs rounded-sm',
                xs: "h-5 gap-1 rounded-micro px-2 text-[11px] [&_svg:not([class*='size-'])]:size-3",
                sm: 'h-6 gap-1.5 rounded-sm px-2 text-[11px]',
                lg: 'h-10 rounded-md px-6 text-sm',
                icon: 'size-8 rounded-sm',
                'icon-xs':
                    "size-5 flex items-center justify-center rounded-micro p-0 [&_svg:not([class*='size-'])]:size-3",
                'icon-sm': 'size-6 flex items-center justify-center rounded-sm p-0',
                'icon-lg': 'size-10 flex items-center justify-center rounded-md p-0',
                bare: '',
            },
        },
        defaultVariants: {
            variant: 'default',
            size: 'default',
        },
    }
);

function Button({
    className,
    variant = 'default',
    size = 'default',
    asChild = false,
    ...props
}: ComponentProps<'button'> &
    VariantProps<typeof buttonVariants> & {
        asChild?: boolean;
    }) {
    const Comp = asChild ? Slot.Root : 'button';

    return (
        <Comp
            data-slot="button"
            data-variant={variant}
            data-size={size}
            className={cn(buttonVariants({ variant, size, className }))}
            {...props}
        />
    );
}

export { Button, buttonVariants };
