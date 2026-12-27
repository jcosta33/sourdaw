/**
 * Shared ISO 266 1/3-octave band definitions (25 Hz to 16 kHz) with contiguous
 * geometric-midpoint edges and half-open `[lowHz, highHz)` bin mapping.
 *
 * Every FFT bin in `[lowHz[0], highHz[28])` maps to exactly one band (zero
 * dead gaps and zero double-counted overlap bins). When a narrow low band
 * contains zero bin centers at a given `(sampleRate, fftSize)`, it falls back
 * to nearest-bin sampling so no band is silently dropped.
 */

export const ISO_THIRD_OCTAVE_CENTERS_HZ = [
    25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150,
    4000, 5000, 6300, 8000, 10000, 12500, 16000,
] as const;

const HALF_THIRD_OCTAVE_RATIO = 2 ** (1 / 6);
const FIRST_TONAL_BIN = 1;

export type ThirdOctaveBandSpec = {
    readonly centerHz: number;
    readonly label: string;
    readonly lowHz: number;
    readonly highHz: number;
};

export type BandBinRange = {
    readonly startBin: number;
    readonly endBin: number;
};

function formatBandLabel(centerHz: number): string {
    if (centerHz >= 1000) {
        const khz = centerHz / 1000;
        const formatted = Number.isInteger(khz) && khz >= 10 ? String(khz) : khz.toFixed(1);
        return `${formatted} kHz`;
    }
    return `${centerHz} Hz`;
}

function buildContiguousBands(): readonly ThirdOctaveBandSpec[] {
    const count = ISO_THIRD_OCTAVE_CENTERS_HZ.length;
    return ISO_THIRD_OCTAVE_CENTERS_HZ.map((centerHz, index) => {
        const prevCenter = index > 0 ? ISO_THIRD_OCTAVE_CENTERS_HZ[index - 1] : undefined;
        const nextCenter = index < count - 1 ? ISO_THIRD_OCTAVE_CENTERS_HZ[index + 1] : undefined;
        const lowHz = prevCenter !== undefined ? Math.sqrt(prevCenter * centerHz) : centerHz / HALF_THIRD_OCTAVE_RATIO;
        const highHz = nextCenter !== undefined ? Math.sqrt(centerHz * nextCenter) : centerHz * HALF_THIRD_OCTAVE_RATIO;
        return {
            centerHz,
            label: formatBandLabel(centerHz),
            lowHz,
            highHz,
        };
    });
}

export const ISO_THIRD_OCTAVE_BANDS: readonly ThirdOctaveBandSpec[] = buildContiguousBands();

/**
 * Maps each of the 29 contiguous ISO 1/3-octave bands to an inclusive FFT bin
 * range `[startBin, endBin]` using half-open frequency intervals `[lowHz, highHz)`.
 */
export function buildThirdOctaveBinRanges(sampleRate: number, fftSize: number): readonly BandBinRange[] {
    const nyquistBin = fftSize >> 1;
    const binWidthHz = sampleRate / fftSize;

    return ISO_THIRD_OCTAVE_BANDS.map((band) => {
        const rawStart = Math.max(FIRST_TONAL_BIN, Math.ceil(band.lowHz / binWidthHz));
        let rawEnd = Math.min(nyquistBin, Math.floor(band.highHz / binWidthHz));
        // Enforce half-open [lowHz, highHz): if bin*binWidthHz === highHz, exclude it from this band
        if (rawEnd >= FIRST_TONAL_BIN && rawEnd * binWidthHz >= band.highHz) {
            rawEnd -= 1;
        }
        if (rawStart <= rawEnd) {
            return { startBin: rawStart, endBin: rawEnd };
        }
        const nearest = Math.min(nyquistBin, Math.max(FIRST_TONAL_BIN, Math.round(band.centerHz / binWidthHz)));
        return { startBin: nearest, endBin: nearest };
    });
}
