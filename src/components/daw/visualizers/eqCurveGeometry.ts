export type BandId = 'low' | 'mid' | 'high';

export type BandState = {
    id: BandId;
    freq: number;
    gain: number;
    q: number;
};

export type ActiveDragState = {
    band: BandId;
    freq: number;
    gain: number;
};

export const MIN_FREQ = 20;
export const MAX_FREQ = 20000;
export const DB_RANGE = 24;

const peakingMag = (freq: number, fc: number, gainDb: number, Q: number): number => {
    if (Math.abs(gainDb) < 0.01) {
        return 0;
    }
    const width = freq / fc;
    const w2 = width * width;
    const bw = width / Q;
    const A = 10 ** (gainDb / 40);
    const num = (1 - w2) ** 2 + (bw * A) ** 2;
    const den = (1 - w2) ** 2 + (bw / A) ** 2;
    return 10 * Math.log10(num / den);
};

export const freqToX = (freq: number, width: number): number =>
    (Math.log10(freq / MIN_FREQ) / Math.log10(MAX_FREQ / MIN_FREQ)) * width;

const xToFreq = (xPos: number, width: number): number => MIN_FREQ * (MAX_FREQ / MIN_FREQ) ** (xPos / width);

export const BAND_FREQ_PARAMS: Record<BandId, string> = {
    low: 'eq-low-freq',
    mid: 'eq-mid-freq',
    high: 'eq-high-freq',
};
export const BAND_GAIN_PARAMS: Record<BandId, string> = {
    low: 'eq-low-gain',
    mid: 'eq-mid-gain',
    high: 'eq-high-gain',
};
const BAND_FREQ_RANGES: Record<BandId, [number, number]> = {
    low: [20, 500],
    mid: [200, 8000],
    high: [2000, 20000],
};

export const combinedBandGainDb = (freq: number, bands: ReadonlyArray<BandState>): number => {
    let total = 0;
    for (const band of bands) {
        total += peakingMag(freq, band.freq, band.gain, band.q);
    }
    return total;
};

export const findNearestBand = (xPos: number, bands: ReadonlyArray<BandState>, width: number): BandState | null => {
    let closest: BandState | null = null;
    let minDist = 20;
    for (const band of bands) {
        const bx = freqToX(band.freq, width);
        const dist = Math.abs(xPos - bx);
        if (dist < minDist) {
            minDist = dist;
            closest = band;
        }
    }
    return closest;
};

export const computeEqDrag = (
    band: BandId,
    point: { xPos: number; yPos: number },
    size: { width: number; height: number }
): ActiveDragState => {
    const [minF, maxF] = BAND_FREQ_RANGES[band];
    const freq = Math.round(Math.max(minF, Math.min(maxF, xToFreq(point.xPos, size.width))));
    const zeroY = size.height / 2;
    const db = -((point.yPos - zeroY) / (size.height / 2)) * DB_RANGE;
    const gain = Math.max(-DB_RANGE, Math.min(DB_RANGE, Math.round(db * 2) / 2));
    return { band, freq, gain };
};
