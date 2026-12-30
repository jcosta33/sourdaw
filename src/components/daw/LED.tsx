import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

type LEDVariant = 'cyan' | 'mint' | 'amber' | 'red';

type LEDProps = {
    on: boolean;
    variant?: LEDVariant;
    /** `xs` is the lamp of a list row, with no border: off it is flat, lit it keeps the socket of a lit lamp. */
    size?: 'xs' | 'sm' | 'md' | 'lg';
    className?: string;
};

/** The lamps the keys light with. Cyan has none of its own, so the theme relights the accent. */
const ON_CLASS_NAMES: Record<LEDVariant, string> = {
    cyan: 'daw-lamp-tone [--key-light:var(--color-accent-cyan)]',
    mint: '[--lamp:var(--color-lamp-play)]',
    amber: '[--lamp:var(--color-lamp)]',
    red: '[--lamp:var(--color-lamp-record)]',
};

const OFF_CLASS_NAMES: Record<LEDVariant, string> = {
    cyan: 'bg-[var(--color-led-off-cyan)]',
    mint: 'bg-[var(--color-led-off-green)]',
    amber: 'bg-[var(--color-led-off-amber)]',
    red: 'bg-[var(--color-led-off-red)]',
};

const sizeStyles = {
    xs: 'size-1',
    sm: 'size-1.5',
    md: 'size-2',
    lg: 'size-3',
};

/** Forced colours draw no background of our own, so the unlit row lamp is a hollow ring there. */
const ROW_OFF_CLASS_NAME = 'bg-[var(--color-lamp-off)] forced-colors:border forced-colors:border-[CanvasText]';

function unlitClassName(variant: LEDVariant, size: keyof typeof sizeStyles): string {
    if (size === 'xs') {
        return ROW_OFF_CLASS_NAME;
    }
    return cn('shadow-[inset_0_1px_2px_var(--color-recess-cut)]', OFF_CLASS_NAMES[variant]);
}

/** A flat lamp set into the panel: lit like a key's lamp when on, a tinted recess when off. */
export const LED = ({ on, variant = 'amber', size = 'md', className }: LEDProps): ReactElement => (
    <div
        className={cn(
            'rounded-full transition-[background-color,box-shadow] duration-fast',
            size !== 'xs' && 'border border-shadow-edge',
            sizeStyles[size],
            on ? cn('daw-led', ON_CLASS_NAMES[variant]) : unlitClassName(variant, size),
            className
        )}
        aria-hidden="true"
    />
);
