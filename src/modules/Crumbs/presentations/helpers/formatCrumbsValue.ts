export function formatSemitones(semitones: number): string {
    // Rounded first, so that a value a hair under zero is not printed with a minus sign.
    const rounded = Number(semitones.toFixed(1));
    const size = Math.abs(rounded).toFixed(1);
    if (rounded < 0) {
        return `−${size} st`;
    }
    if (rounded > 0) {
        return `+${size} st`;
    }
    return `${size} st`;
}

export function formatCents(cents: number): string {
    return `${cents.toFixed(1)} ct`;
}

/** A share of one as a whole percentage. */
export function formatPercent(share: number): string {
    return `${Math.round(share * 100)}%`;
}

export function formatSeconds(seconds: number): string {
    if (seconds < 0.1) {
        return `${Math.round(seconds * 1000)} ms`;
    }
    return `${seconds.toFixed(2)} s`;
}

/** Seconds for a screen reader: the printed value's steps, so a knob arrow press is heard. */
export function formatSpokenSeconds(seconds: number): string {
    if (seconds < 0.1) {
        return formatSeconds(seconds);
    }
    return `${seconds.toFixed(3)} s`;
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

export function formatPan(pan: number): string {
    const percent = Math.round(pan * 100);
    if (percent < 0) {
        return `L${Math.abs(percent)}`;
    }
    if (percent > 0) {
        return `R${percent}`;
    }
    return 'C';
}
