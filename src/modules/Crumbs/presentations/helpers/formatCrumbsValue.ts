/*
 * The `formatSpoken*` texts go down to a knob's Shift step, a tenth of its step, so that a screen
 * reader hears each arrow press. The printed texts stay coarser.
 */

/** `value` to `places` decimals, without the last of them when it is a zero. */
function toSpokenDecimals(value: number, places: number): string {
    return value.toFixed(places).replace(/\.?0$/, '');
}

function signSemitones(rounded: number, size: string): string {
    if (rounded < 0) {
        return `−${size} st`;
    }
    if (rounded > 0) {
        return `+${size} st`;
    }
    return `${size} st`;
}

export function formatSemitones(semitones: number): string {
    // Rounded first, so that a value a hair under zero is not printed with a minus sign.
    const rounded = Number(semitones.toFixed(1));
    return signSemitones(rounded, Math.abs(rounded).toFixed(1));
}

export function formatSpokenSemitones(semitones: number): string {
    const rounded = Number(semitones.toFixed(2));
    return signSemitones(rounded, toSpokenDecimals(Math.abs(rounded), 2));
}

export function formatCents(cents: number): string {
    return `${cents.toFixed(1)} ct`;
}

export function formatSpokenCents(cents: number): string {
    return `${toSpokenDecimals(cents, 2)} ct`;
}

/** A share of one as a whole percentage. */
export function formatPercent(share: number): string {
    return `${Math.round(share * 100)}%`;
}

export function formatSpokenPercent(share: number): string {
    return `${toSpokenDecimals(share * 100, 1)}%`;
}

export function formatSeconds(seconds: number): string {
    if (seconds < 0.1) {
        return `${Math.round(seconds * 1000)} ms`;
    }
    return `${seconds.toFixed(2)} s`;
}

export function formatSpokenSeconds(seconds: number): string {
    if (seconds < 0.1) {
        return `${toSpokenDecimals(seconds * 1000, 1)} ms`;
    }
    return `${toSpokenDecimals(seconds, 4)} s`;
}

export function formatCutoff(hertz: number): string {
    if (hertz >= 1000) {
        return `${(hertz / 1000).toFixed(1)} kHz`;
    }
    return `${Math.round(hertz)} Hz`;
}

/** Cutoff for a screen reader, in whole hertz. */
export function formatSpokenCutoff(hertz: number): string {
    return `${Math.round(hertz)} Hz`;
}

export function formatResonance(resonance: number): string {
    return resonance.toFixed(1);
}

export function formatSpokenResonance(resonance: number): string {
    return toSpokenDecimals(resonance, 2);
}

function sidePan(percent: number): string {
    if (percent < 0) {
        return `L${Math.abs(percent)}`;
    }
    if (percent > 0) {
        return `R${percent}`;
    }
    return 'C';
}

export function formatPan(pan: number): string {
    return sidePan(Math.round(pan * 100));
}

export function formatSpokenPan(pan: number): string {
    return sidePan(Number((pan * 100).toFixed(1)));
}
