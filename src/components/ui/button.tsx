import { type ComponentProps } from 'react';

import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';

import { cn } from '#/utils/Styles/cn';

/** One of several (`role="radio"`): no lamp, and the label says which one is chosen. */
// The pointer moves the idle colour, so only the label of a key that is not chosen changes with it.
const RADIO =
    '[&[role=radio]]:text-choice-idle [&[role=radio]]:hover:[--color-choice-idle:var(--color-text-primary)] [&[role=radio][aria-checked=true]]:text-choice';
/** The key states every recessed variant shares: held, pressed, checked and selected all read as on. */
const ON_SURFACE = `active:daw-key-on aria-pressed:daw-key-on aria-checked:daw-key-on aria-selected:daw-key-on ${RADIO}`;
const KEY_SURFACE = `daw-key hover:daw-key-hover ${ON_SURFACE}`;
const ON_TEXT = 'active:text-text-primary';
// A key's label is quiet at rest and bright under the pointer, held and on. The states move a variable, so a
// caller's own text colour replaces the one class that reads it and holds in every state.
const KEY_LABEL =
    'text-(--key-text) [--key-text:var(--color-text-secondary)] hover:[--key-text:var(--color-text-primary)] active:[--key-text:var(--color-text-primary)] aria-pressed:[--key-text:var(--color-text-primary)] aria-checked:[--key-text:var(--color-text-primary)] aria-selected:[--key-text:var(--color-text-primary)]';
const NEUTRAL_KEY = `${KEY_LABEL} ${KEY_SURFACE}`;
/** A `secondary` key that has something open is pressed in too, with no lamp or line. */
const OPEN_KEY = 'aria-expanded:daw-key-on aria-expanded:[--key-text:var(--color-text-primary)]';
const DANGER_KEY = `text-state-danger [--key-light:var(--color-state-danger)] daw-lamp-tone ${KEY_SURFACE}`;
const FLAT = `text-text-secondary hover:bg-accent hover:text-text-primary ${ON_SURFACE} ${ON_TEXT}`;
/** A key with no room for a lamp dot beside its icon carries the line while it is on. */
const ON_LINE =
    'aria-pressed:daw-lamp-line [&[role=switch][aria-checked=true]]:daw-lamp-line [&[role=checkbox][aria-checked=true]]:daw-lamp-line';

// The variants drawn as flat keys. A flat key has no border, so where its width comes from padding the
// pixel a border used to take on each side is added to the padding.
const KEY_VARIANTS = ['default', 'secondary', 'surface', 'transport', 'outline', 'danger', 'destructive'] as const;
/** The variants drawn with no border, the brass key among them. */
const FLAT_VARIANTS = [...KEY_VARIANTS, 'primary'] as const;
/** The variants that can be on or off, so can carry a lamp. The brass main key never does. */
const LAMP_VARIANTS = [...KEY_VARIANTS, 'ghost'] as const;

const buttonVariants = cva(
    'inline-flex shrink-0 items-center justify-center gap-2 font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow] duration-fast cursor-pointer outline-none disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-offset-0 [&_svg]:pointer-events-none [&_svg]:shrink-0 select-none',
    {
        variants: {
            variant: {
                default: NEUTRAL_KEY,
                primary:
                    'bg-primary daw-brass text-primary-foreground hover:daw-brass-hover active:daw-brass-pressed enabled:aria-pressed:daw-brass-pressed disabled:daw-flush disabled:bg-surface-inset disabled:bg-none disabled:text-text-secondary disabled:opacity-100',
                destructive: DANGER_KEY,
                outline: NEUTRAL_KEY,
                secondary: `${NEUTRAL_KEY} ${OPEN_KEY}`,
                ghost: `border border-transparent ${FLAT}`,
                link: 'text-accent-cyan underline-offset-4 hover:underline',

                // --- DAW Specific Custom Variants ---
                surface: NEUTRAL_KEY,
                transport: NEUTRAL_KEY,
                danger: DANGER_KEY,
                bare: '',
            },
            size: {
                default: 'h-7 px-3.5 text-xs rounded-sm',
                xs: "h-5 gap-1 rounded-micro px-1.5 text-[11px] [&_svg:not([class*='size-'])]:size-3",
                sm: 'h-[26px] gap-1.5 rounded-sm px-2 text-[11px]',
                lg: 'h-10 rounded-md px-6 text-sm',
                icon: 'size-8 rounded-sm',
                'icon-xs':
                    "size-5 flex items-center justify-center rounded-micro p-0 [&_svg:not([class*='size-'])]:size-3",
                'icon-sm': 'size-[26px] flex items-center justify-center rounded-sm p-0',
                /** The transport's small key, the size of the latches beside it. */
                'icon-transport': 'size-6 flex items-center justify-center rounded-sm p-0',
                /** The normal key with an icon in it. */
                'icon-wide': 'h-[26px] w-[34px] flex items-center justify-center rounded-sm p-0',
                'icon-lg': 'size-10 flex items-center justify-center rounded-md p-0',
                bare: '',
            },
        },
        compoundVariants: [
            // Ghost draws a border, which takes one of the 14 pixels at each side.
            { variant: 'ghost', size: 'default', class: 'px-[13px]' },
            { variant: [...FLAT_VARIANTS], size: 'xs', class: 'px-[7px]' },
            { variant: [...FLAT_VARIANTS], size: 'sm', class: 'px-[9px]' },
            { variant: [...FLAT_VARIANTS], size: 'lg', class: 'px-[25px]' },
            { variant: [...LAMP_VARIANTS], size: ['default', 'xs', 'sm', 'lg'], class: 'daw-lamp' },
            { variant: [...LAMP_VARIANTS], size: ['icon', 'icon-lg'], class: 'daw-lamp-over' },
            {
                variant: [...LAMP_VARIANTS],
                size: ['icon-xs', 'icon-sm', 'icon-transport', 'icon-wide'],
                class: ON_LINE,
            },
        ],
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
