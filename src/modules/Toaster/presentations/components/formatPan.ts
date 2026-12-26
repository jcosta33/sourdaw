/** A pad stores its pan from -1 to 1; it reads as the main mixer writes one. */
export function formatPan(pan: number): string {
    const percent = Math.round(pan * 100);
    if (percent === 0) {
        return 'C';
    }
    return percent > 0 ? `R${percent}` : `L${-percent}`;
}
