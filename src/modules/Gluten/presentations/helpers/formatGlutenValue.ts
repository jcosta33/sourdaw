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

/**
 * A level or a share as a screen reader says it, for the same reason. It keeps as many decimals as the knob's
 * finest step needs and drops needless zeros.
 */
export function formatSpokenStep(value: number, finestStep: number, unit: 'dB' | '%'): string {
    const decimals = Math.ceil(-Math.log10(finestStep));
    const rounded = Number(value.toFixed(decimals));
    if (unit === '%') {
        return `${rounded}%`;
    }
    const sign = rounded > 0 ? '+' : '';
    return `${sign}${String(rounded).replace('-', '−')} dB`;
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
        if (value >= 1000) {
            return `${(value / 1000).toFixed(1)} kHz`;
        }
        return `${value.toFixed(0)} Hz`;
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
