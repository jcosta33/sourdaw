import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

type LEDVariant = 'cyan' | 'mint' | 'amber' | 'red';

type LEDProps = {
    on: boolean;
    variant?: LEDVariant;
    size?: 'sm' | 'md' | 'lg';
    className?: string;
};

const ON_CLASS_NAMES: Record<LEDVariant, string> = {
    cyan: 'bg-accent-cyan [--led-light:var(--color-accent-cyan)]',
    mint: 'bg-accent-mint [--led-light:var(--color-accent-mint)]',
    amber: 'bg-lit [--led-light:var(--color-lit)]',
    red: 'bg-state-record [--led-light:var(--color-state-record)]',
};

const OFF_CLASS_NAMES: Record<LEDVariant, string> = {
    cyan: 'bg-[var(--color-led-off-cyan)]',
    mint: 'bg-[var(--color-led-off-green)]',
    amber: 'bg-[var(--color-led-off-amber)]',
    red: 'bg-[var(--color-led-off-red)]',
};

const sizeStyles = {
    sm: 'size-1.5',
    md: 'size-2',
    lg: 'size-3',
};

/** A flat lamp set into the panel: one soft halo in its own colour when on, a tinted recess when off. */
export const LED = ({ on, variant = 'amber', size = 'md', className }: LEDProps): ReactElement => (
    <div
        className={cn(
            'rounded-full border border-shadow-edge transition-[background-color,box-shadow] duration-fast',
            sizeStyles[size],
            on
                ? cn('shadow-[0_0_4px_color-mix(in_srgb,var(--led-light)_60%,transparent)]', ON_CLASS_NAMES[variant])
                : cn('shadow-[inset_0_1px_2px_var(--color-recess-cut)]', OFF_CLASS_NAMES[variant]),
            className
        )}
        aria-hidden="true"
    />
);
