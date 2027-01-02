import { type SliderKeyStepInput } from './useSliderKeyboardGesture';

export type KnobRawDragInput = {
    startValue: number;
    deltaY: number;
    min: number;
    max: number;
    scale: 'linear' | 'log';
    shiftKey: boolean;
};

export function computeKnobRawDragValue({ startValue, deltaY, min, max, scale, shiftKey }: KnobRawDragInput): number {
    const sweepPx = 150;
    const fineFactor = shiftKey ? 0.1 : 1;
    if (scale === 'log' && min > 0) {
        const logSpan = Math.log(max) - Math.log(min);
        const startNorm = (Math.log(startValue) - Math.log(min)) / logSpan;
        const newNorm = Math.max(0, Math.min(1, startNorm + (deltaY / sweepPx) * fineFactor));
        return min * Math.exp(newNorm * logSpan);
    }
    const sensitivity = ((max - min) / sweepPx) * fineFactor;
    return startValue + deltaY * sensitivity;
}

export type KnobClampInput = {
    value: number;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    bipolar: boolean;
};

// The snap-home dead-zone must stay smaller than one keyboard step of the
// active resolution. A fixed (max-min)*1% zone is wider than a step for
// bipolar fine-stepped knobs (e.g. -1..1, step 0.01 → ±0.02 zone), so an
// arrow keystroke computed the next value, the clamp snapped it straight
// back to the default, and the Object.is guard swallowed the change —
// keyboard alone could never leave the default. Half of the smaller of
// (step, 1% of range) still catches a pointer release that lands near the
// default, which is the gesture the snap exists for.
export function clampKnobValue({ value, min, max, step, defaultValue, bipolar }: KnobClampInput): number {
    const snapZone = Math.min(step, (max - min) * 0.01) / 2;
    let clamped = Math.max(min, Math.min(max, value));
    if (bipolar && Math.abs(clamped - defaultValue) < snapZone) {
        clamped = defaultValue;
    }
    return clamped;
}

export type KnobQuantizeInput = {
    raw: number;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    bipolar: boolean;
};

export function quantizeKnobValue({ raw, min, max, step, defaultValue, bipolar }: KnobQuantizeInput): number {
    const safeStep = Math.max(Number.EPSILON, step);
    const stepFromMin = Math.round((raw - min) / safeStep);
    const quantized = min + stepFromMin * safeStep;
    return clampKnobValue({
        value: Number(quantized.toPrecision(15)),
        min,
        max,
        step: safeStep,
        defaultValue,
        bipolar,
    });
}

export type KnobKeyComputation = SliderKeyStepInput & {
    min: number;
    max: number;
    step: number;
    fineStep: number;
    defaultValue: number;
    bipolar: boolean;
};

export function computeKnobKeyValue({
    key,
    shiftKey,
    liveValue,
    min,
    max,
    step,
    fineStep,
    defaultValue,
    bipolar,
}: KnobKeyComputation): number {
    if (key === 'Home') {
        return clampKnobValue({ value: min, min, max, step, defaultValue, bipolar });
    }
    if (key === 'End') {
        return clampKnobValue({ value: max, min, max, step, defaultValue, bipolar });
    }
    const currentStep = Math.max(Number.EPSILON, shiftKey ? fineStep : step);
    const direction = key === 'ArrowUp' || key === 'ArrowRight' ? 1 : -1;
    return quantizeKnobValue({
        raw: liveValue + direction * currentStep,
        min,
        max,
        step: currentStep,
        defaultValue,
        bipolar,
    });
}

export function resolveKnobSteps({
    min = 0,
    max = 100,
    step,
    fineStep,
}: {
    min?: number;
    max?: number;
    step?: number;
    fineStep?: number;
}): { step: number; fineStep: number } {
    const resolvedStep = step ?? Math.max(0.001, (max - min) / 200);
    return {
        step: resolvedStep,
        fineStep: fineStep ?? resolvedStep / 10,
    };
}

export function knobFineDecimals(fineStep: number): number {
    if (!Number.isFinite(fineStep) || fineStep <= 0) {
        return 0;
    }
    const [mantissa = '', expPart] = fineStep.toPrecision(12).split('e');
    const exp = expPart ? Number(expPart) : 0;
    const trimmed = mantissa.includes('.') ? mantissa.replace(/\.?0+$/, '') : mantissa;
    const dotIndex = trimmed.indexOf('.');
    const fracLength = dotIndex === -1 ? 0 : trimmed.length - dotIndex - 1;
    return Math.max(0, fracLength - exp);
}

export function formatStepDecimals(value: number, printedDecimals: number, fineDecimals: number): string {
    const maxDecimals = Math.max(printedDecimals, fineDecimals);
    const stepped = Number(value.toFixed(maxDecimals));
    let decimals = printedDecimals;
    while (decimals < maxDecimals && Number(value.toFixed(decimals)) !== stepped) {
        decimals += 1;
    }
    return value.toFixed(decimals);
}
