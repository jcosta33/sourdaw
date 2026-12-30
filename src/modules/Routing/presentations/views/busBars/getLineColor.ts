/** A track's colour as its lines and marks take it in either theme. */
export function getLineColor(trackColor: string): string {
    return `color-mix(in oklab, ${trackColor} 62%, var(--color-mixer-track-mark-mix))`;
}
