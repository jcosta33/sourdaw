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
    return `color-mix(in oklab, ${trackColor} 62%, var(--color-mixer-track-mark-mix))`;
}
