import { formatStepDecimals } from '#/components/daw/knobMath';

import { type GlutenPatch } from '../../models/GlutenPatch';

import { clampToRange, glutenRatioRange } from './glutenControlRanges';
import { gateFor } from './glutenPanelGates';
import { TOPOLOGY_META } from './glutenTypeAndStyle';

type GlutenKnobUnit = 'dB' | 'dB-width' | ':1' | '%' | 'mix' | 'link' | 'ms' | 'Hz' | 'thousandths';

function formatKnobMilliseconds(value: number, fineDecimals: number): string {
    if (value < 1) {
        const micro = formatStepDecimals(value * 1000, 0, Math.max(0, fineDecimals - 3));
        if (Number(micro) >= 1000) {
            return '1 ms';
        }
        return `${micro} µs`;
    }
    let ms: number;
    if (value < 2) {
        ms = Number(value.toFixed(Math.max(2, fineDecimals)));
    } else {
        ms = Number(value.toFixed(fineDecimals));
    }
    if (ms >= 1000) {
        return `${formatStepDecimals(value / 1000, 2, fineDecimals + 3)} s`;
    }
    return `${ms} ms`;
}

function formatKnobHertz(value: number, fineDecimals: number): string {
    const hertz = Number(value.toFixed(fineDecimals));
    if (hertz >= 1000) {
        return `${Number((hertz / 1000).toFixed(fineDecimals + 3))} kHz`;
    }
    return `${hertz} Hz`;
}

/** Formats a Gluten knob value with its fine-step decimal budget for both display and `aria-valuetext`. */
export function formatGlutenKnobValue(value: number, fineDecimals: number, unit?: GlutenKnobUnit): string {
    if (unit === ':1') {
        return value >= 20 ? '∞:1' : `${formatStepDecimals(value, 1, fineDecimals)}:1`;
    }
    if (unit === 'dB') {
        const number = formatStepDecimals(value, 1, fineDecimals);
        const sign = value > 0 ? '+' : '';
        return `${sign}${number.replace('-', '−')} dB`;
    }
    if (unit === 'dB-width') {
        return `${formatStepDecimals(value, 1, fineDecimals)} dB`;
    }
    if (unit === 'thousandths') {
        return formatStepDecimals(value, 3, fineDecimals);
    }
    if (unit === undefined) {
        return formatStepDecimals(value, 2, fineDecimals);
    }
    if (unit === '%') {
        return `${formatStepDecimals(value, 0, fineDecimals)}%`;
    }
    if (unit === 'mix' || unit === 'link') {
        return `${formatStepDecimals(value * 100, 0, Math.max(0, fineDecimals - 2))}%`;
    }
    if (unit === 'ms') {
        return formatKnobMilliseconds(value, fineDecimals);
    }
    return formatKnobHertz(value, fineDecimals);
}

function formatMilliseconds(value: number): string {
    if (value < 1) {
        return `${(value * 1000).toFixed(0)} µs`;
    }
    if (value >= 1000) {
        return `${(value / 1000).toFixed(2)} s`;
    }
    // A short time keeps the decimals its step can move, without padding a whole number: FET's attack steps by
    // 0.01 ms up to 2 ms.
    if (value < 2) {
        return `${Number(value.toFixed(2))} ms`;
    }
    if (value < 10) {
        return `${Number(value.toFixed(1))} ms`;
    }
    return `${value.toFixed(0)} ms`;
}

function formatHertz(value: number): string {
    if (value >= 1000) {
        return `${(value / 1000).toFixed(1)} kHz`;
    }
    return `${value.toFixed(0)} Hz`;
}

export function formatValue(value: number, unit?: string): string {
    if (!unit) {
        return `${value.toFixed(2)}`;
    }

    if (unit === 'dB') {
        return `${value > 0 ? '+' : ''}${value.toFixed(1).replace('-', '−')} dB`;
    }

    // A span of dB, such as the knee, is not a level above or below zero, so it takes no sign.
    if (unit === 'dB-width') {
        return `${value.toFixed(1)} dB`;
    }

    if (unit === ':1') {
        if (value >= 20) {
            return '∞:1';
        }
        return `${value.toFixed(1)}:1`;
    }

    // A bare number whose whole travel two decimals would print as next to nothing.
    if (unit === 'thousandths') {
        return value.toFixed(3);
    }

    if (unit === 'mix') {
        return `${Math.round(value * 100)}%`;
    }

    if (unit === 'link') {
        return `${Math.round(value * 100)}%`;
    }

    if (unit === 'ms') {
        return formatMilliseconds(value);
    }

    if (unit === 'Hz') {
        return formatHertz(value);
    }

    return `${value.toFixed(2)} ${unit}`;
}

/** The meters' floor, which stands for no signal at all. */
const SILENCE_DB = -100;

/** A measured level, where a plus sign would say nothing. */
export function formatLevel(db: number): string {
    if (db <= SILENCE_DB) {
        return '−∞ dB';
    }
    return `${db.toFixed(1).replace('-', '−')} dB`;
}

/** Stereo correlation, signed except at zero. */
export function formatCorrelation(correlation: number): string {
    const rounded = correlation.toFixed(2);
    if (Number(rounded) === 0) {
        return '0.00';
    }
    if (correlation > 0) {
        return `+${rounded}`;
    }
    return rounded.replace('-', '−');
}

export function formatLatency(samples: number, sampleRate: number): string {
    return `${((samples / sampleRate) * 1000).toFixed(1)} ms`;
}

/** What the Ratio knob and the preset list both read for a patch. */
function formatRatio(patch: GlutenPatch): string {
    // Opto sets its own ratio from the level, so there is no number of this setting to show.
    if (gateFor(patch, 'ratio', 'Ratio').isInert) {
        return 'Auto';
    }
    return formatValue(clampToRange(patch.ratio, glutenRatioRange(patch.topology)), ':1');
}

export function describePreset(patch: GlutenPatch): string {
    const topologyLabel = TOPOLOGY_META[patch.topology].label;
    return `${topologyLabel} · ${formatRatio(patch)} · ${formatValue(patch.threshold, 'dB')}`;
}
