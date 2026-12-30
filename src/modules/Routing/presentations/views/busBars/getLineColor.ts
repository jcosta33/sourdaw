/** A track's colour as its lines and marks take it in either theme; neutral for a track without one. */
export function getLineColor(trackColor: string): string {
    if (trackColor === '') {
        return 'var(--color-text-tertiary)';
    }
    return `color-mix(in oklab, ${trackColor} 62%, var(--color-mixer-track-mark-mix))`;
}
