import { PIANO_KEY_COUNT, STRINGS_ROW_HEIGHT, STRINGS_TOP, STRINGS_X0 } from './grandBouleStringsModel';

export const SPECTRUM_FFT_SIZE = 16_384;
export const SPECTRUM_SMOOTHING = 0.8;
export const SPECTRUM_FLOOR_DB = -100;
export const SPECTRUM_CEIL_DB = -30;
export const SPECTRUM_PX_PER_SEC = 30;
export const SPECTRUM_PLOT_X = STRINGS_X0;
export const SPECTRUM_PLOT_Y = STRINGS_TOP;
export const SPECTRUM_PLOT_WIDTH = 518;
export const SPECTRUM_PLOT_HEIGHT = PIANO_KEY_COUNT * STRINGS_ROW_HEIGHT;
export const SPECTRUM_REDUCED_MOTION_INTERVAL_MS = 1000;

export type RgbTriplet = readonly [number, number, number];

export function buildSpectrumRowBinMap(fftSize: number, sampleRate: number): Float64Array {
    const map = new Float64Array(SPECTRUM_PLOT_HEIGHT);
    if (fftSize <= 0 || sampleRate <= 0) {
        return map;
    }
    for (let row = 0; row < SPECTRUM_PLOT_HEIGHT; row += 1) {
        const keyOffset = (row + 0.5) / STRINGS_ROW_HEIGHT + 0.5 - 49;
        const hz = 440 * 2 ** (keyOffset / 12);
        map[row] = (hz / sampleRate) * fftSize;
    }
    return map;
}

function finiteDb(value: number | undefined): number {
    if (value === undefined || !Number.isFinite(value)) {
        return -200;
    }
    return value;
}

export function sampleSpectrumColumnDb(dbBins: Float32Array, binMap: Float64Array, outColumn: Float32Array): void {
    const rows = Math.min(binMap.length, outColumn.length);
    if (dbBins.length === 0) {
        outColumn.fill(SPECTRUM_FLOOR_DB, 0, rows);
        return;
    }
    const maxBin = dbBins.length - 1;

    for (let row = 0; row < rows; row += 1) {
        const at = binMap[row] ?? 0;
        let next = at;
        if (row < rows - 1) {
            next = binMap[row + 1] ?? at;
        }
        const lo = Math.max(0, Math.min(maxBin, Math.floor(at)));
        const hi = Math.min(maxBin, lo + 1);
        const frac = Math.max(0, Math.min(1, at - lo));
        let db = finiteDb(dbBins[lo]) * (1 - frac) + finiteDb(dbBins[hi]) * frac;

        const upperLimit = Math.min(dbBins.length, next);
        for (let bin = lo + 1; bin < upperLimit; bin += 1) {
            const candidate = dbBins[bin];
            if (candidate !== undefined && Number.isFinite(candidate) && candidate > db) {
                db = candidate;
            }
        }
        outColumn[row] = db;
    }
}

export function interpolateSpectrumColor(stops: readonly RgbTriplet[], normalized: number): RgbTriplet {
    if (stops.length === 0) {
        return [0, 0, 0];
    }
    if (stops.length === 1) {
        return stops[0] ?? [0, 0, 0];
    }
    const clamped = Math.max(0, Math.min(1, normalized));
    const scaled = clamped * (stops.length - 1);
    const index = Math.min(stops.length - 2, Math.floor(scaled));
    const frac = scaled - index;
    const from = stops[index] ?? [0, 0, 0];
    const to = stops[index + 1] ?? from;
    return [
        from[0] + (to[0] - from[0]) * frac,
        from[1] + (to[1] - from[1]) * frac,
        from[2] + (to[2] - from[2]) * frac,
    ];
}

export function computeScrollColumns(deltaMs: number): number {
    if (!Number.isFinite(deltaMs) || deltaMs <= 0) {
        return 0;
    }
    return (deltaMs * SPECTRUM_PX_PER_SEC) / 1000;
}
