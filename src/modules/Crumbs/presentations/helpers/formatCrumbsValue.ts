import { formatStepDecimals } from '#/components/daw/knobMath';

function signSemitones(rounded: number, size: string): string {
    if (rounded < 0) {
        return `−${size} st`;
    }
    if (rounded > 0) {
        return `+${size} st`;
    }
    return `${size} st`;
}

export function formatSemitones(semitones: number, fineDecimals = 1): string {
    // Rounded first, so that a value a hair under zero is not printed with a minus sign.
    const rounded = Number(semitones.toFixed(Math.max(1, fineDecimals)));
    return signSemitones(rounded, formatStepDecimals(Math.abs(rounded), 1, fineDecimals));
}

export function formatCents(cents: number, fineDecimals = 1): string {
    return `${formatStepDecimals(cents, 1, fineDecimals)} ct`;
}

/** A share of one as a percentage. */
export function formatPercent(share: number, fineDecimals = 2): string {
    return `${formatStepDecimals(share * 100, 0, Math.max(0, fineDecimals - 2))}%`;
}

export function formatSeconds(seconds: number, fineDecimals = 3): string {
    if (seconds < 0.1) {
        return `${formatStepDecimals(seconds * 1000, 0, Math.max(0, fineDecimals - 3))} ms`;
    }
    return `${formatStepDecimals(seconds, 2, fineDecimals)} s`;
}

export function formatCutoff(hertz: number, fineDecimals = 0): string {
    const roundedHz = Number(hertz.toFixed(fineDecimals));
    if (roundedHz >= 1000 && Math.abs(roundedHz - Math.round(roundedHz / 100) * 100) < 1e-9) {
        return `${(roundedHz / 1000).toFixed(1)} kHz`;
    }
    return `${formatStepDecimals(hertz, 0, fineDecimals)} Hz`;
}

export function formatResonance(resonance: number, fineDecimals = 1): string {
    return formatStepDecimals(resonance, 1, fineDecimals);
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

export function formatPan(pan: number, fineDecimals = 2): string {
    return sidePan(Number(formatStepDecimals(pan * 100, 0, Math.max(0, fineDecimals - 2))));
}
