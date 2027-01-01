import { type SliderKeyStepInput } from './useSliderKeyboardGesture';

/** dB marks for the fader scale */
export const DB_MARKS = [6, 0, -6, -12, -24, -48] as const;

/** Keyboard coarse step (PageUp/PageDown) as a multiple of the normal step. */
const COARSE_STEP_MULTIPLIER = 10;

export type FaderKeyComputation = SliderKeyStepInput & {
    min: number;
    max: number;
    step: number;
    fineStep: number;
    defaultValue: number;
    bipolar: boolean;
};

export type FaderClampInput = {
    value: number;
    min: number;
    max: number;
    defaultValue: number;
    bipolar: boolean;
};

export function clampAndSnapFaderValue({ value, min, max, defaultValue, bipolar }: FaderClampInput): number {
    let clamped = Number.isNaN(value) ? min : Math.max(min, Math.min(max, value));
    if (bipolar && Math.abs(clamped - defaultValue) < (max - min) * 0.05) {
        clamped = defaultValue;
    }
    return clamped;
}

/**
 * Snap onto the step grid without the binary-float residue that bare
 * `Math.round(v / step) * step` leaves behind — at `step = 0.1` it turns 5.1
 * into 5.1000000000000005, which is invisible in the readout and permanent in
 * the project.
 */
export function snapToStep(value: number, stepSize: number): number {
    if (!(stepSize > 0)) {
        return value;
    }
    return Number((Math.round(value / stepSize) * stepSize).toPrecision(12));
}

export function computeFaderKeyValue({
    key,
    shiftKey,
    liveValue,
    min,
    max,
    step,
    fineStep,
    defaultValue,
    bipolar,
}: FaderKeyComputation): number {
    if (key === 'Home') {
        return clampAndSnapFaderValue({ value: min, min, max, defaultValue, bipolar });
    }
    if (key === 'End') {
        return clampAndSnapFaderValue({ value: max, min, max, defaultValue, bipolar });
    }
    let currentStep = shiftKey ? fineStep : step;
    if (key === 'PageUp' || key === 'PageDown') {
        currentStep = step * COARSE_STEP_MULTIPLIER;
    }
    const direction = key === 'ArrowDown' || key === 'ArrowLeft' || key === 'PageDown' ? -1 : 1;
    const snapped = snapToStep(liveValue + direction * currentStep, currentStep);
    return clampAndSnapFaderValue({ value: snapped, min, max, defaultValue, bipolar });
}

/** The cap's travel in px, or `null` when there is none to divide by. A filled fader reads its track as it is now. */
export function readTravelPx(height: number | 'fill', track: HTMLDivElement | null): number | null {
    const travel = height === 'fill' ? (track?.getBoundingClientRect().height ?? 0) : height;
    return travel > 0 ? travel : null;
}

export function rootSizing(height: number | 'fill'): { className?: string; style?: { height: number } } {
    if (height === 'fill') {
        // 70px with the two 14px margins.
        return { className: 'min-h-[42px] flex-1 self-stretch' };
    }
    return { style: { height } };
}
