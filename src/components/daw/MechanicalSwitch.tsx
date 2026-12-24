import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

type MechanicalSwitchProps = {
    checked: boolean;
    onChange: (checked: boolean) => void;
    className?: string;
    label?: string;
    size?: 'sm' | 'md' | 'lg';
};

/** Each size's track, cap, the cap's two places, and the bulb the cap uncovers below it. */
const SIZES = {
    sm: {
        track: 'w-4 h-7',
        cap: 'h-4',
        off: 'top-[9px]',
        on: 'top-1',
        bulb: 'before:left-1.5 before:top-[22px]',
    },
    md: {
        track: 'w-6 h-10',
        cap: 'h-6',
        off: 'top-3.5',
        on: 'top-1.5',
        bulb: 'before:left-2.5 before:top-[33px]',
    },
    lg: {
        track: 'w-8 h-12',
        cap: 'h-[29px]',
        off: 'top-[17px]',
        on: 'top-1.5',
        bulb: 'before:left-3.5 before:top-[39px]',
    },
} as const;

/**
 * MechanicalSwitch
 *
 * A copper cap lying in a recess. On, it sits up and uncovers a lit bulb below it; off, it covers the bulb.
 */
export function MechanicalSwitch({
    checked,
    onChange,
    className,
    label,
    size = 'md',
}: MechanicalSwitchProps): ReactElement {
    const { track, cap, off, on, bulb } = SIZES[size];

    return (
        <div className={cn('flex flex-col items-center gap-1.5', className)}>
            <button
                type="button"
                role="switch"
                aria-checked={checked}
                onClick={() => onChange(!checked)}
                className={cn(
                    'relative overflow-hidden rounded-md bg-switch-floor shadow-recess',
                    // Painted before the cap, so the cap covers it until it has moved up.
                    checked && ['before:absolute before:size-1 before:rounded-full before:daw-bulb', bulb],
                    // Forced colours drop the recess. An outline of its own leaves the focus outline free.
                    'forced-colors:after:absolute forced-colors:after:inset-0 forced-colors:after:rounded-[inherit] forced-colors:after:border forced-colors:after:border-[CanvasText]',
                    'focus:outline-none focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-border-focus',
                    track
                )}
            >
                <div
                    className={cn(
                        // The cap's line lies across the way it slides.
                        'daw-cap absolute inset-x-0.5 rounded-micro [--cap-line-turn:180deg]',
                        // Forced colours drop the gradients, so the line is drawn again as a fill.
                        'forced-colors:bg-[Canvas] forced-colors:after:absolute forced-colors:after:inset-x-0 forced-colors:after:top-1/2 forced-colors:after:h-px forced-colors:after:bg-[CanvasText]',
                        cap,
                        checked ? on : off
                    )}
                />
            </button>
            {label ? (
                <span className="text-[11px] leading-[13.5px] font-medium uppercase text-text-secondary">{label}</span>
            ) : null}
        </div>
    );
}
