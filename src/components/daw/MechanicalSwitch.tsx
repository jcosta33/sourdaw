import { type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';

type MechanicalSwitchProps = ClosedProps<{
    checked: boolean;
    onChange: (checked: boolean) => void;
    label?: string;
    size?: 'sm' | 'md' | 'lg';
}>;

/** Each size's track, the cap where it is on, how far it slides down off, and the bulb it uncovers below. */
const SIZES = {
    sm: {
        track: 'w-4 h-7',
        cap: 'h-4 top-1',
        off: 'translate-y-[5px]',
        bulb: 'before:left-1.5 before:top-[22px]',
    },
    md: {
        track: 'w-6 h-10',
        cap: 'h-6 top-1.5',
        off: 'translate-y-2',
        bulb: 'before:left-2.5 before:top-[33px]',
    },
    lg: {
        track: 'w-8 h-12',
        cap: 'h-[29px] top-1.5',
        off: 'translate-y-[11px]',
        bulb: 'before:left-3.5 before:top-[39px]',
    },
} as const;

/**
 * MechanicalSwitch
 *
 * A copper cap lying in a recess. On, it sits up and uncovers a lit bulb below it; off, it covers the bulb.
 */
export function MechanicalSwitch({ checked, onChange, label, size = 'md' }: MechanicalSwitchProps): ReactElement {
    const { track, cap, off, bulb } = SIZES[size];

    return (
        <div className="flex flex-col items-center gap-1.5">
            <button
                type="button"
                role="switch"
                aria-checked={checked}
                onClick={() => onChange(!checked)}
                className={cn(
                    'relative overflow-hidden rounded-md daw-recess bg-switch-floor',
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
                        'transition-transform duration-100 motion-reduce:transition-none',
                        // Forced colours drop the gradients, so the line is drawn again as a fill.
                        'forced-colors:bg-[Canvas] forced-colors:after:absolute forced-colors:after:inset-x-0 forced-colors:after:top-1/2 forced-colors:after:h-px forced-colors:after:bg-[CanvasText]',
                        cap,
                        !checked && off
                    )}
                />
            </button>
            {label ? (
                <span className="text-[11px] leading-[13.5px] font-medium uppercase text-text-secondary">{label}</span>
            ) : null}
        </div>
    );
}
