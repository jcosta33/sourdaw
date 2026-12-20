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

function formatDeclaredUnitValue(value: number, unit: string): string {
    switch (unit) {
        case 'Hz':
            return value < 1000 ? `${value.toFixed(0)} Hz` : `${(value / 1000).toFixed(1)} kHz`;
        case 'dB':
            return `${value.toFixed(1)} dB`;
        case 'ms':
            return value < 1000 ? `${value.toFixed(0)} ms` : `${(value / 1000).toFixed(2)} s`;
        case 's':
            return `${value.toFixed(2)} s`;
        case '%':
            return `${value.toFixed(0)}%`;
        default:
            return `${Number(value.toFixed(2))} ${unit}`;
    }
}

/** Format a parameter value for display, using gain/pan laws or descriptor units. */
export const formatParameterValue = (value: number, parameterId: string, unit?: string): string => {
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
        return `${(value * 100).toFixed(0)}%`;
    }
    return formatDeclaredUnitValue(value, unit);
};

/** Format a Y-axis view range in the parameter's unit, preserving the unitless percentage fallback. */
export const formatParameterRange = (min: number, max: number, parameterId: string, unit?: string): string => {
    if (unit === undefined || unit === '') {
        return `${(min * 100).toFixed(0)}–${(max * 100).toFixed(0)}%`;
    }
    return `${formatParameterValue(min, parameterId, unit)}–${formatParameterValue(max, parameterId, unit)}`;
};
