import { type ComponentProps } from 'react';

import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';

import { FOCUS_ROW_CLASS_NAME, HOVER_ROW_CLASS_NAME, SELECTED_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { cn } from '#/utils/Styles/cn';

/** The key states every recessed variant shares: held, pressed, checked and selected all read as on. */
const KEY_SURFACE =
    'daw-key hover:daw-key-hover active:daw-key-on aria-pressed:daw-key-on aria-checked:daw-key-on aria-selected:daw-key-on';
const ON_TEXT = 'active:text-text-primary';
const ON_SURFACE = 'active:daw-key-on aria-pressed:daw-key-on aria-checked:daw-key-on aria-selected:daw-key-on';
const NEUTRAL_KEY = `text-text-primary ${KEY_SURFACE} ${ON_TEXT}`;
const QUIET_KEY = `text-text-secondary hover:text-text-primary ${KEY_SURFACE} ${ON_TEXT}`;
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
                /** One choice in a `DawKeySlot`; its selected and resting looks are added by `Button`. */
                segment: '',
                /** A full-width line in a list; its selected and resting looks are added by `Button`. */
                row: `w-full justify-start text-left whitespace-normal focus-visible:ring-0 focus-visible:outline-solid ${FOCUS_ROW_CLASS_NAME}`,
                'ghost-danger': `border border-transparent text-text-secondary hover:text-state-danger active:text-state-danger ${ON_SURFACE}`,
                primary:
                    'bg-primary daw-brass text-primary-foreground active:daw-brass-pressed disabled:border-border-soft disabled:bg-surface-inset disabled:bg-none disabled:text-text-secondary disabled:opacity-100 disabled:shadow-none',
                destructive: DANGER_KEY,
                outline: QUIET_KEY,
                secondary: NEUTRAL_KEY,
                ghost: `border border-transparent ${FLAT}`,
                link: 'text-text-secondary underline decoration-text-tertiary underline-offset-2 hover:text-text-primary hover:decoration-current',

                // --- DAW Specific Custom Variants ---
                surface: NEUTRAL_KEY,
                transport: QUIET_KEY,
                danger: DANGER_KEY,
                bare: '',
            },
            size: {
                default: 'h-7 px-3 text-xs rounded-sm',
                inline: "gap-1 p-0 text-[11px] [&_svg:not([class*='size-'])]:size-3",
                xs: "h-5 gap-1 rounded-micro px-1.5 text-[11px] [&_svg:not([class*='size-'])]:size-3",
                sm: 'h-6 gap-1.5 rounded-sm px-2 text-[11px]',
                icon: 'size-7 rounded-sm',
                'icon-xs':
                    "size-5 flex items-center justify-center rounded-micro p-0 [&_svg:not([class*='size-'])]:size-3",
                'icon-sm': 'size-6 flex items-center justify-center rounded-sm p-0',
                bare: '',
            },
        },
        // A row's content can take two lines, so its sizes set a floor rather than a height.
        compoundVariants: [
            { variant: 'row', size: 'default', className: 'h-auto min-h-7 py-1' },
            { variant: 'row', size: 'sm', className: 'h-auto min-h-6 py-0.5' },
            { variant: 'row', size: 'xs', className: 'h-auto min-h-5 py-0.5' },
        ],
        defaultVariants: {
            variant: 'default',
            size: 'default',
        },
    }
);

type AriaState = ComponentProps<'button'>['aria-pressed'];

const isOn = (state: AriaState): boolean => state === true || state === 'true';

const isCurrent = (state: ComponentProps<'button'>['aria-current']): boolean =>
    state !== undefined && state !== false && state !== 'false';

/** The looks of `segment` and `row` that depend on whether the button is the selected one. */
function selectionClassName(variant: string | null, props: ComponentProps<'button'>): string | undefined {
    const selected = isOn(props['aria-pressed']) || isOn(props['aria-checked']) || isOn(props['aria-selected']);
    if (variant === 'segment') {
        return selected
            ? 'daw-key-on text-text-primary'
            : 'border border-transparent text-text-secondary hover:text-text-primary active:daw-key-on active:text-text-primary';
    }
    if (variant === 'row') {
        return selected || isCurrent(props['aria-current'])
            ? SELECTED_ROW_CLASS_NAME
            : cn('text-text-secondary', HOVER_ROW_CLASS_NAME);
    }
    return undefined;
}

function Button({
    className,
    variant = 'default',
    size = 'default',
    asChild = false,
    fullWidth = false,
    grow = false,
    ...props
}: ComponentProps<'button'> &
    VariantProps<typeof buttonVariants> & {
        asChild?: boolean;
        fullWidth?: boolean;
        /** Take an equal share of the free space in a flex parent. */
        grow?: boolean;
    }) {
    const Comp = asChild ? Slot.Root : 'button';

    return (
        <Comp
            data-slot="button"
            data-variant={variant}
            data-size={size}
            className={cn(
                buttonVariants({ variant, size }),
                selectionClassName(variant, props),
                fullWidth && 'w-full',
                grow && 'min-w-0 flex-1',
                className
            )}
            {...props}
        />
    );
}

export { Button, buttonVariants };
