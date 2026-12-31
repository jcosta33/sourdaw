const NEUTRAL_COLOR = 'var(--color-text-tertiary)';

export function hasTrackColor(trackColor: string | null): boolean {
    return trackColor !== null && trackColor.trim() !== '';
}

/** A track's own colour, or the neutral one for a track without one. */
export function getTintColor(trackColor: string): string {
    if (!hasTrackColor(trackColor)) {
        return NEUTRAL_COLOR;
    }
    return trackColor;
}

/** A track's colour as its lines and marks take it in either theme; neutral for a track without one. */
export function getLineColor(trackColor: string): string {
    if (!hasTrackColor(trackColor)) {
        return NEUTRAL_COLOR;
    }
    const mixed = `color-mix(in oklab, ${trackColor} 62%, var(--color-mixer-track-mark-mix))`;
    // Held so that a very bright or very dark track colour still stands off the floor and its own column tint.
    const lightness = 'clamp(var(--routing-line-min-lightness), l, var(--routing-line-max-lightness))';
    return `oklch(from ${mixed} ${lightness} c h)`;
}
