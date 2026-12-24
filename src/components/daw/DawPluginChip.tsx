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

/** A key that is on: the light colour under it, and the label mixed from that light. */
const ACTIVE_TONE_CLASS_NAMES: Record<NonNullable<DawPluginChipProps['tone']>, string> = {
    neutral: '[--key-light:var(--color-lit)] text-text-primary',
    amber: '[--key-light:var(--color-accent-amber)] text-key-label',
    cyan: '[--key-light:var(--color-accent-cyan)] text-key-label',
    peach: '[--key-light:var(--color-accent-peach)] text-key-label',
    lavender: '[--key-light:var(--color-accent-lavender)] text-key-label',
    mint: '[--key-light:var(--color-accent-mint)] text-key-label',
    steel: '[--key-light:var(--color-accent-steel)] text-key-label',
    danger: '[--key-light:var(--color-state-danger)] text-key-label',
    rose: '[--key-light:var(--color-accent-rose)] text-key-label',
    // Indigo is too dark to stay readable at the theme's share of the light.
    indigo: '[--key-light:var(--color-accent-indigo)] [--key-label-tone:70%] text-key-label',
    sage: '[--key-light:var(--color-accent-sage)] text-key-label',
    copper: '[--key-light:var(--color-accent-copper)] text-key-label',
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

export const DawPluginChip = ({
    active,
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
    const radio = props.role === 'radio';

    let keyClassName: string;
    if (radio && active) {
        keyClassName = 'daw-key-on [&[role=radio]]:bg-none text-choice';
    } else if (radio) {
        keyClassName = 'daw-key text-choice-idle';
    } else if (active) {
        keyClassName = cn('daw-key-on', ACTIVE_TONE_CLASS_NAMES[tone]);
    } else {
        keyClassName = 'daw-key text-text-secondary';
    }

    return (
        <button
            type={type}
            aria-pressed={props.role === 'radio' ? undefined : active}
            style={{ fontSize: SIZE_FONT_SIZES[size], ...style }}
            className={cn(
                'inline-flex items-center justify-center font-medium transition-[background-color,border-color,color,box-shadow]',
                'disabled:pointer-events-none disabled:opacity-45',
                // Forced colours drop the ring, so the hidden outline is what shows focus there.
                'focus:outline-none focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring',
                SIZE_CLASS_NAMES[size],
                SHAPE_CLASS_NAMES[shape],
                caps ? 'uppercase tracking-[0.18em]' : '',
                keyClassName,
                // Hover feedback is a promise that the control will respond, so
                // an inert chip must not make it. Chosen here rather than with
                // an `aria-disabled:hover:` variant because two variants of the
                // same property resolve by stylesheet order, not by class-list
                // order, and this has to win.
                !active && !inert ? 'hover:daw-key-hover' : '',
                !active && !inert && !radio ? 'hover:text-text-primary' : '',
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
