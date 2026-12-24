import { type ComponentProps } from 'react';

import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';

import { FOCUS_ROW_CLASS_NAME, HOVER_ROW_CLASS_NAME, PICK_ONE_ROW_CLASS_NAMES } from '#/components/daw/rowState';
import { cn } from '#/utils/Styles/cn';

/** One of several (`role="radio"`): no lamp, and the label says which one is chosen. */
const RADIO = '[&[role=radio]]:bg-none [&[role=radio]]:text-choice-idle [&[role=radio][aria-checked=true]]:text-choice';
/** The key states every recessed variant shares: held, pressed, checked and selected all read as on. */
const ON_SURFACE = `active:daw-key-on aria-pressed:daw-key-on aria-checked:daw-key-on aria-selected:daw-key-on-line ${RADIO}`;
const KEY_SURFACE = `daw-key hover:daw-key-hover ${ON_SURFACE}`;
const ON_TEXT = 'active:text-text-primary';
const NEUTRAL_KEY = `text-text-primary ${KEY_SURFACE} ${ON_TEXT}`;
const ON_LABEL =
    'active:text-key-label aria-pressed:text-key-label aria-checked:text-key-label aria-selected:text-key-label';
const DANGER_KEY = `text-state-danger [--key-light:var(--color-state-danger)] ${KEY_SURFACE} ${ON_LABEL}`;
const FLAT = `text-text-secondary hover:bg-accent hover:text-text-primary ${ON_SURFACE} ${ON_TEXT}`;

// The variants drawn as flat keys. A flat key has no border, so where its width comes from padding the
// pixel a border used to take on each side is added to the padding.
const KEY_VARIANTS = ['default', 'destructive'] as const;

const buttonVariants = cva(
    'inline-flex shrink-0 items-center justify-center gap-2 font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow] duration-fast cursor-pointer outline-none disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-offset-0 [&_svg]:pointer-events-none [&_svg]:shrink-0 select-none',
    {
        variants: {
            variant: {
                default: NEUTRAL_KEY,
                /** One choice in a `DawKeySlot`, and meaningless outside one; `Button` adds both of its looks. */
                segment: '',
                /** A full-width line in a list; its selected and resting looks are added by `Button`. */
                row: `w-full justify-start text-left whitespace-normal focus-visible:ring-0 focus-visible:outline-solid ${FOCUS_ROW_CLASS_NAME}`,
                'ghost-danger': `border border-transparent text-text-secondary hover:text-state-danger active:text-state-danger ${ON_SURFACE}`,
                primary:
                    'bg-primary daw-brass text-primary-foreground hover:daw-brass-hover active:daw-brass-pressed disabled:border-border-soft disabled:bg-surface-inset disabled:bg-none disabled:text-text-secondary disabled:opacity-100 disabled:shadow-none',
                destructive: DANGER_KEY,
                ghost: `border border-transparent ${FLAT}`,
                link: 'text-text-secondary underline decoration-text-tertiary underline-offset-2 hover:text-text-primary hover:decoration-current',
                bare: '',
            },
            size: {
                default: 'h-7 px-[14px] text-xs rounded-sm',
                inline: "gap-1 p-0 text-[11px] [&_svg:not([class*='size-'])]:size-3",
                xs: "h-5 gap-1 rounded-micro px-1.5 text-[11px] [&_svg:not([class*='size-'])]:size-3",
                sm: 'h-[26px] gap-1.5 rounded-sm px-2 text-[11px]',
                icon: 'size-8 rounded-sm',
                'icon-xs':
                    "size-5 flex items-center justify-center rounded-micro p-0 [&_svg:not([class*='size-'])]:size-3",
                'icon-sm': 'size-[26px] flex items-center justify-center rounded-sm p-0',
                /** The normal key with an icon in it. */
                'icon-wide': 'h-[26px] w-[34px] flex items-center justify-center rounded-sm p-0',
                bare: '',
            },
            fullWidth: { true: 'w-full' },
            /** Take an equal share of the free space in a flex parent. */
            grow: { true: 'min-w-0 flex-1' },
        },
        compoundVariants: [
            // Behind a 1px border, 13px of padding draws the same 14px from the face to the label.
            { variant: ['primary', 'ghost', 'ghost-danger'], size: 'default', class: 'px-[13px]' },
            { variant: [...KEY_VARIANTS], size: 'xs', class: 'px-[7px]' },
            { variant: [...KEY_VARIANTS], size: 'sm', class: 'px-[9px]' },
            // A row's content can take two lines, so its sizes set a floor rather than a height.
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

/** A segment's label and corner are the same at every size, which `size` alone would not leave them. */
const SEGMENT_LABEL = 'text-xs font-[450] rounded-md';

/** The looks of `segment` and `row` that depend on whether the button is the selected one. */
function selectionClassName(variant: string | null, props: ComponentProps<'button'>): string | undefined {
    const selected = isOn(props['aria-pressed']) || isOn(props['aria-checked']) || isOn(props['aria-selected']);
    if (variant === 'segment') {
        return cn(
            SEGMENT_LABEL,
            selected
                ? 'daw-recess daw-forced-on text-choice'
                : 'text-choice-idle hover:bg-key-hover-bottom active:daw-recess active:text-choice'
        );
    }
    if (variant === 'row') {
        return selected || isCurrent(props['aria-current'])
            ? PICK_ONE_ROW_CLASS_NAMES.selected
            : cn(PICK_ONE_ROW_CLASS_NAMES.idle, HOVER_ROW_CLASS_NAME);
    }
    return undefined;
}

type ButtonStyle = VariantProps<typeof buttonVariants>;

/** The `inline` size has no padding, so a boxed look would put its label against the edges: only `link` takes it. */
type ButtonLook =
    | { variant: 'link'; size?: ButtonStyle['size'] }
    | { variant?: ButtonStyle['variant']; size?: Exclude<ButtonStyle['size'], 'inline'> };

function Button({
    className,
    variant = 'default',
    size = 'default',
    asChild = false,
    fullWidth,
    grow,
    ...props
}: ComponentProps<'button'> &
    ButtonLook &
    Pick<ButtonStyle, 'fullWidth' | 'grow'> & {
        asChild?: boolean;
    }) {
    const Comp = asChild ? Slot.Root : 'button';

    return (
        <Comp
            data-slot="button"
            data-variant={variant}
            data-size={size}
            className={cn(
                buttonVariants({ variant, size, fullWidth, grow }),
                selectionClassName(variant, props),
                className
            )}
            {...props}
        />
    );
}

export { Button, buttonVariants };
