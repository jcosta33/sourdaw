/**
 * Constants for the automation lane view — curve types, shape presets,
 * and shared coordinate conversion helpers.
 */
import { formatGainDb } from '#/utils/audioLevelLaw';

import { type AutomationCurveType } from '../../models/AutomationViewTypes';

type AutomationShapeType = 'sine' | 'triangle' | 'sawtooth-up' | 'sawtooth-down' | 'square' | 'random';

export const CURVE_OPTIONS: { value: AutomationCurveType; label: string }[] = [
    { value: 'linear', label: 'Linear' },
    { value: 's-curve', label: 'S-Curve (Smooth)' },
    { value: 'exponential', label: 'Exponential' },
    { value: 'step', label: 'Step (Hold)' },
    { value: 'stairs', label: 'Stairs' },
    { value: 'smooth', label: 'Smooth (Spline)' },
];

export const SHAPE_OPTIONS: { value: AutomationShapeType; glyph: string; label: string }[] = [
    { value: 'sine', glyph: '∿', label: 'Sine' },
    { value: 'triangle', glyph: '△', label: 'Triangle' },
    { value: 'sawtooth-up', glyph: '⟋', label: 'Sawtooth Up' },
    { value: 'sawtooth-down', glyph: '⟍', label: 'Sawtooth Down' },
    { value: 'square', glyph: '⊓', label: 'Square' },
    { value: 'random', glyph: '⚡', label: 'Random' },
];

/** Map curve type to single-char label for breakpoint nodes. */
export const curveLabel = (curve: AutomationCurveType): string => {
    switch (curve) {
        case 's-curve':
            return 'S';
        case 'exponential':
            return 'E';
        case 'step':
            return '⌐';
        case 'stairs':
            return '⊏';
        case 'smooth':
            return '~';
        case 'linear':
        case 'bezier':
        default:
            return '';
    }
};

const SIGNIFICANT_DIGITS = 4;

function formatSignificantValue(value: number, significantDigits = SIGNIFICANT_DIGITS): string {
    if (value === 0) {
        return '0';
    }
    const magnitude = Math.floor(Math.log10(Math.abs(value)));
    const decimals = Math.min(100, Math.max(0, significantDigits - 1 - magnitude));
    const fixed = value.toFixed(decimals);
    if (value !== 0 && Number(fixed) === 0) {
        return value.toPrecision(significantDigits);
    }
    if (!fixed.includes('.')) {
        return fixed;
    }
    return fixed.replace(/0+$/, '').replace(/\.$/, '');
}

function formatFixedPrecision(value: number, fractionDigits: number): string {
    const fixed = value.toFixed(fractionDigits);
    if (value !== 0 && Number(fixed) === 0) {
        return formatSignificantValue(value);
    }
    return fixed;
}

function formatDeclaredUnitValue(value: number, unit: string): string {
    switch (unit) {
        case 'Hz':
            return value < 1000 ? `${formatSignificantValue(value)} Hz` : `${(value / 1000).toFixed(1)} kHz`;
        case 'dB':
            return `${formatFixedPrecision(value, 1)} dB`;
        case 'ms':
            return value < 1000 ? `${formatSignificantValue(value)} ms` : `${(value / 1000).toFixed(2)} s`;
        case 's':
            return `${formatFixedPrecision(value, 2)} s`;
        case '%':
            return `${formatSignificantValue(value)}%`;
        default: {
            const separator = unit === ':1' ? '' : ' ';
            return `${formatSignificantValue(value)}${separator}${unit}`;
        }
    }
}

export type ParameterDisplayRange = {
    minValue: number;
    maxValue: number;
};

function isNormalizedUnitlessRange(range?: ParameterDisplayRange): boolean {
    if (range === undefined) {
        return true;
    }
    return (
        Number.isFinite(range.minValue) &&
        Number.isFinite(range.maxValue) &&
        range.minValue >= -1 &&
        range.maxValue <= 1
    );
}

/** Format a parameter value for display, using gain/pan laws or descriptor units. */
export const formatParameterValue = (
    value: number,
    parameterId: string,
    unit?: string,
    parameterRange?: ParameterDisplayRange
): string => {
    if (parameterId === 'gain') {
        return `${formatGainDb(value)} dB`;
    }
    if (parameterId === 'pan') {
        if (Math.abs(value) < 0.01) {
            return 'C';
        }
        return value > 0 ? `${(value * 100).toFixed(0)}R` : `${(-value * 100).toFixed(0)}L`;
    }
    if (unit === undefined || unit === '') {
        if (!isNormalizedUnitlessRange(parameterRange)) {
            return formatSignificantValue(value);
        }
        return `${formatSignificantValue(value * 100)}%`;
    }
    return formatDeclaredUnitValue(value, unit);
};

export type ParameterDisplayOptions = {
    unit?: string;
    parameterRange?: ParameterDisplayRange;
};

/** Format a Y-axis view range in the parameter's unit, preserving the unitless percentage fallback. */
export const formatParameterRange = (
    min: number,
    max: number,
    parameterId: string,
    options?: ParameterDisplayOptions
): string => {
    const { unit, parameterRange } = options ?? {};
    if (
        parameterId !== 'gain' &&
        parameterId !== 'pan' &&
        (unit === undefined || unit === '') &&
        isNormalizedUnitlessRange(parameterRange)
    ) {
        return `${formatSignificantValue(min * 100)}–${formatSignificantValue(max * 100)}%`;
    }
    return `${formatParameterValue(min, parameterId, unit, parameterRange)}–${formatParameterValue(max, parameterId, unit, parameterRange)}`;
};
