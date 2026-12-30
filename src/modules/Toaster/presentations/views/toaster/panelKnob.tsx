import { type ReactElement, useState } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';

type PanelKnobProps = {
    name: string;
    valueText: string;
    value: number;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    onChange: (value: number) => void;
    gestureOwner?: string;
    unavailable?: boolean;
    /** The ring fills from the middle, for a value with a centre. */
    bipolar?: boolean;
};

/**
 * A footer knob. One the pad sound cannot use stays focusable and says why: its title serves the pointer and
 * a screen reader, and the same line is drawn above it while it has keyboard focus.
 */
export const PanelKnob = ({ unavailable = false, ...knobProps }: PanelKnobProps): ReactElement => {
    const [isFocused, setIsFocused] = useState(false);
    const reason = unavailable ? `${knobProps.name} is unavailable for this pad sound` : undefined;

    return (
        <div
            role="presentation"
            className="relative flex min-w-0 justify-center"
            onFocus={() => setIsFocused(true)}
            onBlur={() => setIsFocused(false)}
            onKeyDown={(event) => {
                if (event.key === 'Escape' && isFocused && reason !== undefined) {
                    event.preventDefault();
                    setIsFocused(false);
                }
            }}
        >
            <DeviceKnob
                {...knobProps}
                size="panel-sm"
                tone="toaster"
                disabled={unavailable}
                dimmed={unavailable}
                title={reason}
            />
            {reason !== undefined && isFocused ? (
                <span
                    role="tooltip"
                    className="daw-floating-surface pointer-events-none absolute bottom-full z-20 w-max max-w-40 rounded-sm px-2 py-1 text-center text-[11px] leading-[13px] text-text-primary"
                >
                    {reason}
                </span>
            ) : null}
        </div>
    );
};
