/**
 * Sum of squared Hann window weights for a window of `windowLength` samples.
 * Used for Parseval-accurate one-sided spectral power normalization.
 */
export function hannEnergySum(windowLength: number): number {
    if (windowLength <= 1) {
        return windowLength === 1 ? 1 : 0;
    }
    const denom = windowLength - 1;
    let sum = 0;
    for (let i = 0; i < windowLength; i++) {
        const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
        sum += w * w;
    }
    return sum;
}
