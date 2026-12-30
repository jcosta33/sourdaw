import { type GlutenPatch } from '../../models/GlutenPatch';

import { clampToRange, glutenRatioRange } from './glutenControlRanges';
import { gateFor } from './glutenPanelGates';
import { TOPOLOGY_META } from './glutenTypeAndStyle';

/**
 * A time as a screen reader says it, where the printed text rounds more coarsely than its knob steps. It keeps
 * the finest step, a fine drag's 0.001 ms or 0.1 ms, and drops needless zeros.
 */
export function formatSpokenMilliseconds(value: number): string {
    if (value < 1) {
        return `${Math.round(value * 1000)} µs`;
    }
    if (value >= 1000) {
        return `${Number((value / 1000).toFixed(4))} s`;
    }
    return `${Number(value.toFixed(3))} ms`;
}

/**
 * A frequency as a screen reader says it, for the same reason. It keeps the finest step of a fine drag on any
 * frequency knob, 0.1 Hz, and drops needless zeros.
 */
export function formatSpokenHertz(value: number): string {
    const hertz = Number(value.toFixed(1));
    if (hertz >= 1000) {
        return `${Number((hertz / 1000).toFixed(4))} kHz`;
    }
    return `${hertz} Hz`;
}

/** The decimals each unit is printed with. A share is a percentage here, and a bare number has no unit. */
const PRINTED_DECIMALS = { dB: 1, 'dB-width': 1, ':1': 1, '%': 0, thousandths: 3, bare: 2 } as const;

/**
 * A value as a screen reader says it: as printed, with more decimals only where the print would hide a step the
 * knob can take.
 */
export function formatSpokenStep(
    value: number,
    finestStep: number,
    unit?: Exclude<keyof typeof PRINTED_DECIMALS, 'bare'>
): string {
    if (unit === ':1' && value >= 20) {
        return '∞:1';
    }

    const finestDecimals = Math.ceil(-Math.log10(finestStep));
    const stepped = Number(value.toFixed(finestDecimals));
    let decimals: number = PRINTED_DECIMALS[unit ?? 'bare'];
    while (decimals < finestDecimals && Number(value.toFixed(decimals)) !== stepped) {
        decimals += 1;
    }
    const number = value.toFixed(decimals);

    if (unit === 'dB') {
        const sign = value > 0 ? '+' : '';
        return `${sign}${number.replace('-', '−')} dB`;
    }
    if (unit === 'dB-width') {
        return `${number} dB`;
    }
    if (unit === 'thousandths') {
        return number;
    }
    return `${number}${unit ?? ''}`;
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
export function formatRatio(patch: GlutenPatch): string {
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
