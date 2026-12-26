import { fft, nextPowerOfTwo } from './fft';

/** Coarse search runs on block-mean decimated signals; refinement then runs at full rate. */
const DECIMATION = 16;
const REFINE_RADIUS_SAMPLES = 64;
const REFINE_CHUNK_SECONDS = 4;

export const DEFAULT_ALIGN_MAX_MS = 1000;

/**
 * Lag convention: `capture[n]` corresponds to `reference[n - lag]`, so a positive
 * lag means the capture lags (starts later than) the reference.
 */
export type Alignment = { lagSamples: number; correlation: number };

function decimate(signal: Float32Array): Float64Array {
    const out = new Float64Array(Math.floor(signal.length / DECIMATION));
    for (let index = 0; index < out.length; index++) {
        let sum = 0;
        for (let offset = 0; offset < DECIMATION; offset++) {
            sum += signal[index * DECIMATION + offset]!;
        }
        out[index] = sum / DECIMATION;
    }
    return out;
}

/** Best lag, in decimated samples, of `capture` against `reference` within +-`maxLag`, by FFT cross-correlation. */
function coarseLag(capture: Float64Array, reference: Float64Array, maxLag: number): number {
    const size = nextPowerOfTwo(capture.length + reference.length);
    const captureReal = new Float64Array(size);
    const captureImag = new Float64Array(size);
    const referenceReal = new Float64Array(size);
    const referenceImag = new Float64Array(size);
    captureReal.set(capture);
    referenceReal.set(reference);
    fft(captureReal, captureImag);
    fft(referenceReal, referenceImag);
    // capture * conj(reference); its inverse transform at k is sum(capture[n + k] * reference[n]).
    for (let index = 0; index < size; index++) {
        const real = captureReal[index]! * referenceReal[index]! + captureImag[index]! * referenceImag[index]!;
        const imag = captureImag[index]! * referenceReal[index]! - captureReal[index]! * referenceImag[index]!;
        captureReal[index] = real;
        captureImag[index] = imag;
    }
    fft(captureReal, captureImag, true);
    let bestLag = 0;
    let bestValue = Number.NEGATIVE_INFINITY;
    for (let lag = -maxLag; lag <= maxLag; lag++) {
        const value = captureReal[(lag + size) % size]!;
        if (value > bestValue) {
            bestValue = value;
            bestLag = lag;
        }
    }
    return bestLag;
}

/** Normalised dot product of the capture and reference over the overlap implied by `lag`. */
export function overlapCorrelation(capture: Float32Array, reference: Float32Array, lag: number): number {
    const start = Math.max(0, lag);
    const end = Math.min(capture.length, reference.length + lag);
    let dot = 0;
    let captureEnergy = 0;
    let referenceEnergy = 0;
    for (let index = start; index < end; index++) {
        const c = capture[index]!;
        const r = reference[index - lag]!;
        dot += c * r;
        captureEnergy += c * c;
        referenceEnergy += r * r;
    }
    const denominator = Math.sqrt(captureEnergy * referenceEnergy);
    return denominator > 0 ? dot / denominator : 0;
}

function refineLag(capture: Float32Array, reference: Float32Array, sampleRate: number, coarse: number): number {
    let start = Math.max(0, coarse + REFINE_RADIUS_SAMPLES);
    let end = Math.min(capture.length, reference.length + coarse - REFINE_RADIUS_SAMPLES);
    if (end <= start) {
        throw new Error('Capture and reference overlap too little to align.');
    }
    const maxChunk = Math.round(REFINE_CHUNK_SECONDS * sampleRate);
    if (end - start > maxChunk) {
        start += Math.floor((end - start - maxChunk) / 2);
        end = start + maxChunk;
    }
    let bestLag = coarse;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (let lag = coarse - REFINE_RADIUS_SAMPLES; lag <= coarse + REFINE_RADIUS_SAMPLES; lag++) {
        let dot = 0;
        let energy = 0;
        for (let index = start; index < end; index++) {
            const r = reference[index - lag]!;
            dot += capture[index]! * r;
            energy += r * r;
        }
        const score = energy > 0 ? dot / Math.sqrt(energy) : 0;
        if (score > bestScore) {
            bestScore = score;
            bestLag = lag;
        }
    }
    return bestLag;
}

export function alignSignals(
    capture: Float32Array,
    reference: Float32Array,
    sampleRate: number,
    alignMaxMs: number
): Alignment {
    const maxLagSamples = Math.round((alignMaxMs / 1000) * sampleRate);
    const coarse =
        coarseLag(decimate(capture), decimate(reference), Math.ceil(maxLagSamples / DECIMATION)) * DECIMATION;
    const lagSamples = refineLag(capture, reference, sampleRate, coarse);
    return { lagSamples, correlation: overlapCorrelation(capture, reference, lagSamples) };
}
