import { type ReactElement, type ButtonHTMLAttributes, type Ref } from 'react';

import { cn } from '#/utils/Styles/cn';

type LatchButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
    active?: boolean;
    /** What the latch means, which picks the colour of its light. `primary` is the brass transport Play. */
    variant?: 'lit' | 'solo' | 'mute' | 'record' | 'play' | 'primary';
    size?: 'xs' | 'sm' | 'md' | 'lg' | 'icon' | 'icon-sm';
    ref?: Ref<HTMLButtonElement>;
};

/** A key that is on: the light colour under it, and the label in the same colour. */
const ON_STYLES = {
    lit: { key: '[--key-light:var(--color-lit)]', label: 'text-lit' },
    solo: { key: '[--key-light:var(--color-state-solo)]', label: 'text-state-solo' },
    mute: { key: '[--key-light:var(--color-state-mute)]', label: 'text-state-mute' },
    record: { key: '[--key-light:var(--color-state-record)]', label: 'text-state-record' },
    play: { key: '[--key-light:var(--color-state-play)]', label: 'text-state-play' },
};

/**
 * LatchButton
 *
 * A DAW toggle recessed into the panel. It stays where it is when it latches; the light under it says
 * it is on. Built for React 19 (no forwardRef).
 */
export function LatchButton({
    active = false,
    variant = 'lit',
    size = 'md',
    className,
    children,
    ref,
    ...props
}: LatchButtonProps): ReactElement {
    const sizeStyles = {
        xs: 'h-5 px-1.5 text-[11px] rounded-micro',
        sm: 'h-6 px-2 text-[11px] rounded-sm',
        md: 'h-8 px-3 text-xs rounded-sm',
        lg: 'h-10 px-4 text-sm rounded-md',
        icon: 'size-6 flex items-center justify-center rounded-sm p-0 text-[11px]',
        'icon-sm': 'size-5 flex items-center justify-center rounded-sm p-0 text-[11px]',
    };

    let keyClassName: string;
    let labelClassName: string;
    if (variant === 'primary') {
        keyClassName = 'bg-primary daw-brass active:daw-brass-pressed data-[active=true]:daw-brass-pressed';
        labelClassName = 'text-primary-foreground';
    } else if (active) {
        keyClassName = cn('daw-key-on', ON_STYLES[variant].key);
        labelClassName = ON_STYLES[variant].label;
    } else {
        keyClassName = 'daw-key hover:daw-key-hover';
        labelClassName = 'text-text-secondary hover:text-text-primary';
    }

    return (
        <button
            ref={ref}
            type="button"
            data-active={active}
            className={cn(
                // Base structure & smooth DAW transitions
                'relative inline-flex items-center justify-center font-medium select-none overflow-hidden cursor-pointer',
                'transition-[color,background-color,border-color,box-shadow] duration-fast easing-press',
                'focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                'disabled:opacity-50 disabled:pointer-events-none',

                // Hardware layout size
                sizeStyles[size],
                keyClassName,

                className
            )}
            {...props}
        >
            <span className={cn('flex items-center gap-1.5', labelClassName)}>{children}</span>
        </button>
    );
}
