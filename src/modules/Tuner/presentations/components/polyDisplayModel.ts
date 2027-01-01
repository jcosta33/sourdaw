export const GUITAR_STRINGS = ['E2', 'A2', 'D3', 'G3', 'B3', 'E4'] as const;

export function formatPolyReadout(sounding: boolean, cents: number): string {
    if (!sounding) {
        return '—';
    }
    const sign = cents >= 0 ? '+' : '';
    return `${sign}${cents.toFixed(1)}c`;
}

export function polyMarkerLeft(cents: number): number {
    return 50 + Math.max(-48, Math.min(48, cents));
}
