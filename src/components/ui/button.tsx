import { type ComponentProps, type MouseEvent } from 'react';

import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';

import { FOCUS_ROW_CLASS_NAME, HOVER_ROW_CLASS_NAME, PICK_ONE_ROW_CLASS_NAMES } from '#/components/daw/rowState';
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
/** A `default` key that has something open is pressed in too, with no lamp and no tint. */
const OPEN_KEY = 'aria-expanded:daw-key-on aria-expanded:[--key-text:var(--color-text-primary)]';
const DANGER_KEY = `text-state-danger [--key-light:var(--color-state-danger)] daw-lamp-tone ${KEY_SURFACE}`;
const FLAT = `text-text-secondary hover:bg-accent hover:text-text-primary ${ON_SURFACE} ${ON_TEXT}`;
/** A key with no room for a lamp dot beside its icon lights the icon while it is on. */
const ON_ICON =
    'aria-pressed:daw-lamp-icon [&[role=switch][aria-checked=true]]:daw-lamp-icon [&[role=checkbox][aria-checked=true]]:daw-lamp-icon';

// The variants drawn as flat keys. A flat key has no border, so where its width comes from padding the
// pixel a border used to take on each side is added to the padding.
const KEY_VARIANTS = ['default', 'destructive'] as const;
/** The variants drawn with no border, the brass and ghost keys among them: a key turned on keeps its width. */
const FLAT_VARIANTS = [...KEY_VARIANTS, 'ghost', 'ghost-danger', 'primary'] as const;
/** The variants that can be on or off, so can carry a lamp. The brass main key never does. */
const LAMP_VARIANTS = [...KEY_VARIANTS, 'ghost'] as const;
/** The variants whose disabled look is the one in `main.css` (`daw-key-quiet`). The brass key has its own. */
const QUIET_VARIANTS = [...KEY_VARIANTS, 'segment', 'row', 'ghost', 'ghost-danger', 'link'] as const;

const buttonVariants = cva(
    'inline-flex shrink-0 items-center justify-center gap-2 font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow] duration-fast cursor-pointer outline-none disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-offset-0 [&_svg]:pointer-events-none [&_svg]:shrink-0 select-none',
    {
        variants: {
            variant: {
                default: `${NEUTRAL_KEY} ${OPEN_KEY}`,
                /** One choice in a `DawKeySlot`, and meaningless outside one; `Button` adds both of its looks. */
                segment: '',
                /** A full-width line in a list; its selected and resting looks are added by `Button`. */
                row: `w-full justify-start text-left whitespace-normal focus-visible:ring-0 focus-visible:outline-solid ${FOCUS_ROW_CLASS_NAME}`,
                'ghost-danger': `daw-ghost-edge text-text-secondary hover:text-state-danger active:text-state-danger ${ON_SURFACE}`,
                primary:
                    'bg-primary daw-brass text-primary-foreground hover:daw-brass-hover active:daw-brass-pressed enabled:aria-pressed:daw-brass-pressed disabled:daw-flush disabled:bg-surface-inset disabled:bg-none disabled:text-label-unavailable disabled:opacity-100',
                destructive: DANGER_KEY,
                ghost: `daw-ghost-edge ${FLAT}`,
                link: 'text-text-secondary underline decoration-text-tertiary underline-offset-2 hover:text-text-primary hover:decoration-current',
                bare: '',
            },
            size: {
                default: 'h-7 px-3.5 text-xs rounded-sm',
                lg: 'h-9 rounded-sm px-4 text-[13px]',
                xl: 'h-10 rounded-sm px-[18px] text-sm',
                inline: "gap-1 p-0 text-[11px] [&_svg:not([class*='size-'])]:size-3",
                xs: "h-5 gap-1 rounded-micro px-1.5 text-[11px] [&_svg:not([class*='size-'])]:size-3",
                sm: 'h-[26px] gap-1.5 rounded-sm px-2 text-[11px]',
                /** A key in a dialog's foot, where the decision is taken. */
                dialog: 'h-9 rounded-sm px-5 text-xs',
                /** A key of a question that waits for an answer: a confirmation or a prompt. */
                question: 'h-8 rounded-sm px-4 text-xs',
                /** A named key of the transport and title bars: its lamp, then its word. */
                bar: 'h-[26px] rounded-sm px-[9px] text-dense',
                /** A device panel's key. */
                panel: 'h-7 min-w-7 gap-[7px] rounded-sm px-[11px] text-xs leading-[1.3]',
                /** A device panel's key where the row is tight. */
                'panel-sm': 'h-6 min-w-7 gap-[7px] rounded-sm px-[11px] text-xs leading-[1.3]',
                /** One choice in a `panel` size `DawKeySlot`; the `segment` look sets its label and corner. */
                'panel-segment': 'h-6 px-2.5',
                icon: 'size-8 rounded-sm',
                'icon-xs':
                    "size-5 flex items-center justify-center rounded-micro p-0 [&_svg:not([class*='size-'])]:size-3",
                'icon-sm': 'size-[26px] flex items-center justify-center rounded-sm p-0',
                /** The transport's small key, the size of the latches beside it. */
                'icon-transport': 'size-6 flex items-center justify-center rounded-sm p-0',
                /** The normal key with an icon in it. */
                'icon-wide': 'h-[26px] w-[34px] flex items-center justify-center rounded-sm p-0',
                /** A device panel's square key. */
                'icon-panel':
                    "size-7 flex items-center justify-center rounded-sm p-0 [&_svg:not([class*='size-'])]:size-[15px]",
                /** The square key beside `panel-sm`. */
                'icon-panel-sm':
                    "size-6 flex items-center justify-center rounded-sm p-0 [&_svg:not([class*='size-'])]:size-[15px]",
                bare: '',
            },
            fullWidth: { true: 'w-full' },
            /** Take an equal share of the free space in a flex parent. */
            grow: { true: 'min-w-0 flex-1' },
            /** `false` leaves out the lamp dot, for a key whose own label already says its state. */
            lamp: { true: '', false: '' },
        },
        compoundVariants: [
            { variant: [...QUIET_VARIANTS], class: 'daw-key-quiet disabled:opacity-100' },
            { variant: [...FLAT_VARIANTS], size: 'xs', class: 'px-[7px]' },
            { variant: [...FLAT_VARIANTS], size: 'sm', class: 'px-[9px]' },
            { variant: 'primary', size: 'lg', class: 'px-[18px] text-sm' },
            { variant: 'primary', size: 'question', class: 'text-[13px]' },
            {
                variant: [...LAMP_VARIANTS],
                size: ['default', 'lg', 'xl', 'xs', 'sm', 'bar', 'panel', 'panel-sm'],
                lamp: true,
                class: 'daw-lamp',
            },
            { variant: [...LAMP_VARIANTS], size: 'icon', lamp: true, class: 'daw-lamp-over' },
            {
                variant: [...LAMP_VARIANTS],
                size: ['icon-xs', 'icon-sm', 'icon-transport', 'icon-wide', 'icon-panel', 'icon-panel-sm'],
                class: ON_ICON,
            },
            // The main key of a dialog's foot has a larger label than the keys beside it.
            { variant: 'primary', size: 'dialog', class: 'text-sm font-normal' },
            // A row's content can take two lines, so its sizes set a floor rather than a height.
            { variant: 'row', size: 'default', className: 'h-auto min-h-7 py-1' },
            { variant: 'row', size: 'lg', className: 'h-auto min-h-9 py-1' },
            { variant: 'row', size: 'xl', className: 'h-auto min-h-10 py-1' },
            { variant: 'row', size: 'sm', className: 'h-auto min-h-6 py-0.5' },
            { variant: 'row', size: 'xs', className: 'h-auto min-h-5 py-0.5' },
        ],
        defaultVariants: {
            variant: 'default',
            size: 'default',
            lamp: true,
        },
    }
);

type AriaState = ComponentProps<'button'>['aria-pressed'];

const isOn = (state: AriaState): boolean => state === true || state === 'true';

const isCurrent = (state: ComponentProps<'button'>['aria-current']): boolean =>
    state !== undefined && state !== false && state !== 'false';

/** A segment's label and corner are the same at every size, which `size` alone would not leave them. */
const SEGMENT_LABEL = 'text-xs rounded-md';

/** A device panel's segment lies flat: a quiet fill says it is chosen, and holding it down presses nothing in. */
const PANEL_SEGMENT_CLASS_NAMES = {
    selected: 'bg-choice-fill daw-forced-on text-choice',
    idle: 'text-choice-idle hover:bg-choice-fill-hover hover:text-choice',
} as const;

/** A row that can be chosen is dim while another one is. A row with no chosen state is an action, so it is bright. */
function rowClassName(selected: boolean, props: ComponentProps<'button'>): string {
    if (selected || isCurrent(props['aria-current'])) {
        return PICK_ONE_ROW_CLASS_NAMES.selected;
    }

    const states = [props['aria-pressed'], props['aria-checked'], props['aria-selected'], props['aria-current']];
    const label = states.some((state) => state !== undefined) ? PICK_ONE_ROW_CLASS_NAMES.idle : 'text-text-primary';
    return cn(label, HOVER_ROW_CLASS_NAME);
}

/** The looks of `segment` and `row` that depend on whether the button is the selected one. */
function selectionClassName(
    variant: string | null,
    size: string | null,
    props: ComponentProps<'button'>
): string | undefined {
    const selected = isOn(props['aria-pressed']) || isOn(props['aria-checked']) || isOn(props['aria-selected']);
    if (variant === 'segment' && size === 'panel-segment') {
        return cn(SEGMENT_LABEL, selected ? PANEL_SEGMENT_CLASS_NAMES.selected : PANEL_SEGMENT_CLASS_NAMES.idle);
    }
    if (variant === 'segment') {
        return cn(
            SEGMENT_LABEL,
            selected
                ? 'bg-choice-fill daw-forced-on text-choice'
                : 'text-choice-idle hover:bg-choice-fill-hover hover:text-text-secondary active:bg-choice-fill active:text-choice'
        );
    }
    if (variant === 'row') {
        return rowClassName(selected, props);
    }
    return undefined;
}

const cancelDefault = (event: MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault();
};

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
    lamp,
    unavailable = false,
    onClick,
    onMouseDown,
    ...props
}: ComponentProps<'button'> &
    ButtonLook &
    Pick<ButtonStyle, 'fullWidth' | 'grow' | 'lamp'> & {
        asChild?: boolean;
        /** Can't be used yet, but stays in the Tab order: drawn like a disabled key, with no click or press focus. */
        unavailable?: boolean;
    }) {
    const Comp = asChild ? Slot.Root : 'button';

    return (
        <Comp
            data-slot="button"
            data-variant={variant}
            data-size={size}
            data-unavailable={unavailable || undefined}
            aria-disabled={unavailable || undefined}
            className={cn(
                buttonVariants({ variant, size, fullWidth, grow, lamp }),
                selectionClassName(variant, size, props),
                // After the looks, whose text size would otherwise drop it from the merged classes.
                size === 'panel-segment' && 'leading-[1.3]',
                className
            )}
            {...props}
            // A click also submits a form or follows a link, so an unavailable key cancels it.
            onClick={unavailable ? cancelDefault : onClick}
            // A press on a disabled key gives it no focus, so one on an unavailable key gives none either.
            onMouseDown={unavailable ? cancelDefault : onMouseDown}
        />
    );
}

export { Button, buttonVariants };
