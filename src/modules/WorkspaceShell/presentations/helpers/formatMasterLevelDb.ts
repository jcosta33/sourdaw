/**
 * The level of a linear master peak in dB, without its unit. The meter admits +Infinity samples, so a
 * blown-up output reads as "+∞", the sibling of the "−∞" silence notation. Both bars write a true
 * minus sign.
 */
export function formatMasterLevelDb(level: number): string {
    if (Number.isNaN(level) || level <= 0) {
        return '−∞';
    }
    if (!Number.isFinite(level)) {
        return '+∞';
    }
    return (20 * Math.log10(level)).toFixed(1).replace('-', '−');
}
