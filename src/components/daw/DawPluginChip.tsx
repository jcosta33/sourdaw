import { type ButtonHTMLAttributes, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

type DawPluginChipProps = ButtonHTMLAttributes<HTMLButtonElement> & {
    /**
     * Declares a selection state: both `true` and `false` render
     * `aria-pressed` on an ordinary button. Omit it for a one-shot action, or
     * use a radio role for `aria-checked` semantics instead. An explicit caller
     * `aria-pressed` still wins.
     */
    active?: boolean;
    /**
     * One of several, for a group that announces its choice with `aria-pressed`: draws like a radio, with no lamp
     * and no tone.
     */
    choice?: boolean;
    tone?:
        | 'neutral'
        | 'amber'
        | 'cyan'
        | 'peach'
        | 'lavender'
        | 'mint'
        | 'steel'
        | 'danger'
        | 'rose'
        | 'indigo'
        | 'sage'
        | 'copper';
    size?: 'xs' | 'sm';
    shape?: 'pill' | 'soft';
    caps?: boolean;
};

/** The colour of a lit chip's lamp. The label keeps the normal text colour. */
const ACTIVE_TONE_CLASS_NAMES: Record<NonNullable<DawPluginChipProps['tone']>, string> = {
    neutral: '',
    amber: 'daw-lamp-tone [--key-light:var(--color-accent-amber)]',
    cyan: 'daw-lamp-tone [--key-light:var(--color-accent-cyan)]',
    peach: 'daw-lamp-tone [--key-light:var(--color-accent-peach)]',
    lavender: 'daw-lamp-tone [--key-light:var(--color-accent-lavender)]',
    mint: 'daw-lamp-tone [--key-light:var(--color-accent-mint)]',
    steel: 'daw-lamp-tone [--key-light:var(--color-accent-steel)]',
    danger: 'daw-lamp-tone [--key-light:var(--color-state-danger)]',
    rose: 'daw-lamp-tone [--key-light:var(--color-accent-rose)]',
    indigo: 'daw-lamp-tone [--key-light:var(--color-accent-indigo)]',
    sage: 'daw-lamp-tone [--key-light:var(--color-accent-sage)]',
    copper: 'daw-lamp-tone [--key-light:var(--color-accent-copper)]',
};

const SIZE_CLASS_NAMES: Record<NonNullable<DawPluginChipProps['size']>, string> = {
    // A flat key has no border: the pixel one took on each side is in the padding.
    xs: 'min-h-6 px-[9px] py-[3px]',
    sm: 'min-h-6 px-[13px] py-[5px]',
};

const SIZE_FONT_SIZES: Record<NonNullable<DawPluginChipProps['size']>, string> = {
    xs: 'var(--text-metadata)',
    sm: 'var(--text-label)',
};

const SHAPE_CLASS_NAMES: Record<NonNullable<DawPluginChipProps['shape']>, string> = {
    pill: 'rounded-sm',
    soft: 'rounded-lg',
};

/**
 * Whether the caller has marked this chip inert with `aria-disabled`.
 *
 * A chip that a device's current mode makes inert is expressed with
 * `aria-disabled` rather than the native attribute — deliberately, so it stays
 * focusable and a keyboard user can still reach the `title` explaining itself
 * (`ProofChamberPanel`'s `GatedChip` states the reasoning). The cost of that
 * choice was invisible until it was measured: the disabled styling below was
 * keyed on the **native** attribute alone, so every `aria-disabled` chip in the
 * app rendered pixel-identical to a live one, kept its hover states, and
 * swallowed clicks in silence. The Dutch Oven has shipped that way since #1519.
 *
 * The attribute is `Booleanish`, so `"false"` has to be excluded rather than
 * merely testing for presence.
 */
function isAriaDisabled(value: DawPluginChipProps['aria-disabled']): boolean {
    return value === true || value === 'true';
}

type ChipState = {
    active: boolean;
    /** One choice out of a group, whether the group announces it as a radio or as a pressed button. */
    oneOfSeveral: boolean;
};

/**
 * The key and label of a chip, by whether it is on and whether it is one of several. A chosen one of several lies
 * flat with the quiet choice fill; an unchosen one is a bare label, and its edge stays only in forced colours.
 */
function keyClassNames({ active, oneOfSeveral, tone }: ChipState & Pick<Required<DawPluginChipProps>, 'tone'>): string {
    if (oneOfSeveral) {
        return active ? 'bg-choice-fill daw-forced-on text-choice' : 'daw-ghost-edge text-choice-idle';
    }
    return active ? cn('daw-key-on text-text-primary', ACTIVE_TONE_CLASS_NAMES[tone]) : 'daw-key text-text-secondary';
}

/** A chip that is off answers the pointer, and reads as pressed while held, unless it is inert. */
function hoverClassNames({ active, oneOfSeveral, inert }: ChipState & { inert: boolean }): string {
    // Hover feedback is a promise that the control will respond, so an inert chip must not make it. Chosen here
    // rather than with an `aria-disabled:hover:` variant because two variants of the same property resolve by
    // stylesheet order, not by class-list order, and this has to win.
    if (active || inert) {
        return '';
    }
    // One of several is never pressed in: pressing is for keys that are on, not for every choice.
    return oneOfSeveral
        ? 'hover:bg-choice-fill-hover hover:text-text-primary'
        : 'hover:daw-key-hover hover:text-text-primary active:daw-key-on active:text-text-primary';
}

export const DawPluginChip = ({
    active,
    choice,
    tone = 'neutral',
    size = 'xs',
    shape = 'pill',
    caps = true,
    className,
    style,
    type = 'button',
    children,
    ...props
}: DawPluginChipProps): ReactElement => {
    const inert = isAriaDisabled(props['aria-disabled']);
    // One of several has no lamp and no tone: the pressed shape and the label say which is chosen.
    const oneOfSeveral = choice === true || props.role === 'radio';

    return (
        <button
            type={type}
            aria-pressed={props.role === 'radio' ? undefined : active}
            style={{ fontSize: SIZE_FONT_SIZES[size], fontWeight: 'var(--weight-small)', ...style }}
            className={cn(
                oneOfSeveral ? '' : 'daw-lamp',
                'inline-flex items-center justify-center font-medium transition-[background-color,border-color,color,box-shadow]',
                'disabled:pointer-events-none disabled:opacity-45',
                // Forced colours drop the ring, so the hidden outline is what shows focus there.
                'focus:outline-none focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring',
                SIZE_CLASS_NAMES[size],
                SHAPE_CLASS_NAMES[shape],
                caps ? 'uppercase' : '',
                // An omitted `active` is a one-shot chip, which draws as one that is off.
                keyClassNames({ active: active === true, oneOfSeveral, tone }),
                hoverClassNames({ active: active === true, oneOfSeveral, inert }),
                // Not `pointer-events-none`: the reason lives in `title`, and
                // suppressing pointer events would take the explanation away
                // with the interactivity.
                inert ? 'cursor-not-allowed opacity-45' : '',
                className
            )}
            {...props}
        >
            {children}
        </button>
    );
};
