import { type ReactElement } from 'react';

import { RotaryKnob, type GestureAuthority } from '#/components/daw/RotaryKnob';

export type ProofChainKnobProps = {
    caption: string;
    displayValue: string;
    value: number;
    onChange: (value: number, isTransient?: boolean) => void;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    ariaLabel?: string;
    bipolar?: boolean;
    arcOrigin?: number;
    arcColor?: string;
    bypassed?: boolean;
    inactive?: boolean;
    title?: string;
};

/** 56px panel rotary knob with caption and value readout below for Proof's Chain row. */
export const ProofChainKnob = ({
    caption,
    displayValue,
    value,
    onChange,
    min,
    max,
    step,
    defaultValue,
    gestureOwner,
    gestureAuthority,
    ariaLabel,
    bipolar = false,
    arcOrigin,
    arcColor,
    bypassed = false,
    inactive = false,
    title,
}: ProofChainKnobProps): ReactElement => {
    let resolvedArcColor = arcColor ?? 'var(--proof-dev)';
    if (bypassed || inactive) {
        resolvedArcColor = 'var(--proof-quiet)';
    }

    return (
        <div className="proof-kn">
            <RotaryKnob
                value={value}
                onChange={onChange}
                min={min}
                max={max}
                step={step}
                defaultValue={defaultValue}
                bipolar={bipolar}
                arcOrigin={arcOrigin}
                size="panel"
                arcColor={resolvedArcColor}
                dimmed={false}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                aria-label={ariaLabel ?? caption}
                aria-valuetext={displayValue}
                title={title}
            />
            <span className="proof-kn-cap">{caption}</span>
            <span className="proof-kn-val">{displayValue}</span>
        </div>
    );
};
