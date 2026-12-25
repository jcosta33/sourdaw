/**
 * One axis of a pad as a slider for the keyboard and screen readers. Its keys are the knob's (`RotaryKnob`):
 * arrows step, Shift makes the step a tenth, Home and End go to the ends. It draws nothing; the pad it lies
 * over shows the focus, and its artwork finds the focused slider by its orientation.
 */
import { type KeyboardEvent, type ReactElement } from 'react';

import { speakPercent } from './knobValueText';

const STEP = 0.01;
const FINE_STEP = 0.001;

/** Where a key takes a value from 0 to 1, or null when the key has nothing to write. */
function keyValue(event: KeyboardEvent, value: number): number | null {
    // Home and End write even at their end, so that a resting pad can be applied from it.
    if (event.key === 'Home') {
        return 0;
    }
    if (event.key === 'End') {
        return 1;
    }
    const isIncrement = event.key === 'ArrowUp' || event.key === 'ArrowRight';
    const step = event.shiftKey ? FINE_STEP : STEP;
    const stepped = Math.round((value + (isIncrement ? step : -step)) / step) * step;
    const next = Math.max(0, Math.min(1, Number(stepped.toPrecision(15))));
    return next === value ? null : next;
}

const KEYS = new Set(['ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowLeft', 'Home', 'End']);

type PadAxisSliderProps = {
    name: string;
    orientation: 'horizontal' | 'vertical';
    /** 0 to 1. */
    value: number;
    /** What the value counts, such as "Left to right". */
    words: string;
    /** False while the value is not yet part of what is heard. */
    applied: boolean;
    onSet: (value: number) => void;
};

export const PadAxisSlider = ({
    name,
    orientation,
    value,
    words,
    applied,
    onSet,
}: PadAxisSliderProps): ReactElement => (
    <div
        role="slider"
        tabIndex={0}
        aria-label={name}
        aria-orientation={orientation}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Number((value * 100).toFixed(1))}
        aria-valuetext={`${words} ${speakPercent(value)}${applied ? '' : ', not applied'}`}
        className="pointer-events-none absolute inset-0 outline-none"
        onKeyDown={(event) => {
            if (!KEYS.has(event.key)) {
                return;
            }
            event.preventDefault();
            const next = keyValue(event, value);
            if (next !== null) {
                onSet(next);
            }
        }}
    />
);
