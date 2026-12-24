import { type ReactElement, type ButtonHTMLAttributes, type Ref } from 'react';

import { cn } from '#/utils/Styles/cn';

type LatchButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
    active?: boolean;
    /** What the latch means, which picks the colour of its light. `primary` is the brass transport Play. */
    variant?: 'lit' | 'solo' | 'mute' | 'record' | 'play' | 'primary';
    /** The `transport` sizes are the drawn keys of the transport bar. */
    size?: 'xs' | 'sm' | 'md' | 'lg' | 'icon' | 'icon-sm' | 'transport' | 'transport-play' | 'transport-toggle';
    ref?: Ref<HTMLButtonElement>;
};

/** A flat key has no border: the pixel one took on each side of a padded size is in the padding. */
const KEY_PADDING: Partial<Record<NonNullable<LatchButtonProps['size']>, string>> = {
    xs: 'px-[5px]',
    sm: 'px-[7px]',
    md: 'px-[13px]',
    lg: 'px-[17px]',
};

/** The light under a key that is on, by what the latch means. The label takes its colour from the light. */
// The label shares keep the five labels readable and at least 8 apart in both themes.
const ON_LIGHTS = {
    lit: '[--key-light:var(--color-lit)] [--key-label-tone:64%]',
    solo: '[--key-light:var(--color-state-solo)] [--key-label-tone:84%]',
    mute: '[--key-light:var(--color-state-mute)] [--key-label-tone:72%]',
    record: '[--key-light:var(--color-state-record)] [--key-label-tone:90%]',
    play: '[--key-light:var(--color-state-play)] [--key-label-tone:96%]',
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
        xs: 'h-5 px-1 text-[11px] rounded-micro',
        sm: 'h-[26px] px-1.5 text-[11px] rounded-sm',
        md: 'h-8 px-3 text-xs rounded-sm',
        lg: 'h-10 px-4 text-sm rounded-md',
        icon: 'size-6 flex items-center justify-center rounded-sm p-0 text-[11px]',
        // Drawn 18px high. The pseudo element keeps the 20px there is to hit, which clipping would cut off.
        'icon-sm':
            "w-5 h-[18px] flex items-center justify-center rounded-sm p-0 text-[11px] overflow-visible after:absolute after:inset-x-0 after:-inset-y-px after:content-['']",
        transport: 'size-9 flex items-center justify-center rounded-sm p-0 text-[11px]',
        'transport-play': 'h-9 w-14 flex items-center justify-center rounded-sm p-0 text-[11px]',
        'transport-toggle': 'h-9 w-8 flex items-center justify-center rounded-sm p-0 text-[11px]',
    };

    let keyClassName: string;
    let labelClassName: string;
    if (variant === 'primary') {
        keyClassName =
            'bg-primary daw-brass hover:daw-brass-hover active:daw-brass-pressed data-[active=true]:daw-brass-pressed';
        labelClassName = 'text-primary-foreground';
    } else if (active) {
        keyClassName = cn('daw-key-on', ON_LIGHTS[variant]);
        labelClassName = 'text-key-label';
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
                'focus:outline-none focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring',
                'disabled:opacity-50 disabled:pointer-events-none',

                // Hardware layout size
                sizeStyles[size],
                variant !== 'primary' && KEY_PADDING[size],
                keyClassName,

                className
            )}
            {...props}
        >
            <span className={cn('flex items-center gap-1.5', labelClassName)}>{children}</span>
        </button>
    );
}
