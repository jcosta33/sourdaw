export const KAISER_SINC_BLOCK_FRAMES = 4096;

const PASSBAND_FRACTION = 20000 / 22050;
const ATTENUATION_DB = 105;
// Kaiser's design formulas give the window shape and length for this attenuation. The stopband,
// not the cutoff, sits at the lower rate's Nyquist so the transition band cannot alias or image.
const KAISER_BETA = 0.1102 * (ATTENUATION_DB - 8.7);

export type KaiserSincFilterDesign = {
    /** Taps on each side of the output position. */
    half: number;
    /** Sinc cutoff as a fraction of the input Nyquist. */
    cutoff: number;
    windowPeak: number;
};

export type KaiserSincWeightsAt = (phase: number) => Float64Array;

export function sanitizePcmSample(sample: number): number {
    return Number.isFinite(sample) ? sample : 0;
}

export function resampledFrameCount(inputLength: number, inputRate: number, outputRate: number): number {
    return Math.round((inputLength * outputRate) / inputRate);
}

function sinc(value: number): number {
    return Math.abs(value) < 1e-12 ? 1 : Math.sin(Math.PI * value) / (Math.PI * value);
}

/** Zeroth-order modified Bessel function, by its power series. */
function besselI0(value: number): number {
    let sum = 1;
    let term = 1;
    let previous = 0;
    for (let order = 1; sum !== previous; order++) {
        term *= (value / (2 * order)) ** 2;
        previous = sum;
        sum += term;
    }
    return sum;
}

export function designKaiserSincFilter(inputRate: number, outputRate: number): KaiserSincFilterDesign {
    const nyquist = Math.min(inputRate, outputRate) / 2;
    const passbandEdge = nyquist * PASSBAND_FRACTION;
    const transition = (2 * Math.PI * (nyquist - passbandEdge)) / inputRate;
    const tapCount = Math.ceil((ATTENUATION_DB - 7.95) / (2.285 * transition));
    return {
        half: Math.ceil(tapCount / 2),
        cutoff: (passbandEdge + nyquist) / inputRate,
        windowPeak: besselI0(KAISER_BETA),
    };
}

/** One weight per tap, from `half - 1` frames before the output position's base to `half` after. */
function createWeights(design: KaiserSincFilterDesign, phase: number): Float64Array {
    const { half, cutoff, windowPeak } = design;
    return Float64Array.from({ length: 2 * half }, (_, index) => {
        const distance = index - half + 1 - phase;
        const window = besselI0(KAISER_BETA * Math.sqrt(Math.max(0, 1 - (distance / half) ** 2)));
        return (cutoff * sinc(cutoff * distance) * window) / windowPeak;
    });
}

export function createKaiserSincWeightsCache(design: KaiserSincFilterDesign): KaiserSincWeightsAt {
    // Absolute-position rounding gives multiple binary fractions per rational phase. Keep
    // those exact, retaining at most one bounded block's weights across channels and replays.
    const cache = new Map<number, Float64Array>();
    return (phase) => {
        const cached = cache.get(phase);
        if (cached) {
            return cached;
        }
        const weights = createWeights(design, phase);
        if (cache.size === KAISER_SINC_BLOCK_FRAMES) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) {
                cache.delete(oldest);
            }
        }
        cache.set(phase, weights);
        return weights;
    };
}

export function convolveKaiserSinc(plane: Float64Array, offset: number, weights: Float64Array): number {
    let sum = 0;
    for (let tap = 0; tap < weights.length; tap++) {
        sum += (plane[offset + tap] ?? 0) * (weights[tap] ?? 0);
    }
    return sum;
}
