import { type ReactElement } from 'react';

import { RotaryKnob } from '#/components/daw/RotaryKnob';

type GrandBoulePianoKnobProps = {
    value: number;
    onChange: (value: number, isTransient?: boolean) => void;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    label: string;
    readout: string;
    arcColor: string;
    big?: boolean;
    bipolar?: boolean;
    arcOrigin?: number;
    dead?: boolean;
    deadTitle?: string;
};

export const GrandBoulePianoKnob = ({
    value,
    onChange,
    min,
    max,
    step,
    defaultValue,
    label,
    readout,
    arcColor,
    big = false,
    bipolar = false,
    arcOrigin,
    dead = false,
    deadTitle,
}: GrandBoulePianoKnobProps): ReactElement => (
    <div className="grand-boule-kn">
        <RotaryKnob
            value={value}
            onChange={onChange}
            min={min}
            max={max}
            step={step}
            defaultValue={defaultValue}
            size={big ? 'panel-lg' : 'panel'}
            bipolar={bipolar}
            arcOrigin={arcOrigin}
            arcColor={dead ? 'var(--gb-quiet)' : arcColor}
            disabled={dead}
            dimmed={dead}
            title={dead ? deadTitle : undefined}
            aria-label={label}
            aria-valuetext={readout}
        />
        <span className="grand-boule-cap mt-[7px]">{label}</span>
        <span className="grand-boule-val">{readout}</span>
    </div>
);
