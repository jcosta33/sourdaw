/**
 * Pure TypeScript iterative Cooley-Tukey radix-2 FFT with Hann windowing.
 *
 * Uses a bounded module-level lookup table for power-of-two Hann windows up to
 * 16384 samples (never mutates `Meyda` singletons). Computes the one-sided
 * magnitude spectrum (length `fftSize / 2 + 1`) for a frame of real samples
 * with per-frame DC mean removal over real samples and Hann windowing.
 */

const MAX_CACHED_WINDOW_LENGTH = 16384;
const hannWindowCache = new Map<number, Float64Array>();

function isPowerOfTwo(value: number): boolean {
    return Number.isInteger(value) && value >= 2 && (value & (value - 1)) === 0;
}

function buildHannWindow(length: number): Float64Array {
    const window = new Float64Array(length);
    if (length === 1) {
        window[0] = 1;
    } else if (length > 1) {
        const denom = length - 1;
        for (let index = 0; index < length; index++) {
            window[index] = 0.5 * (1 - Math.cos((2 * Math.PI * index) / denom));
        }
    }
    return window;
}

function getHannWindow(length: number): Float64Array {
    if (isPowerOfTwo(length) && length <= MAX_CACHED_WINDOW_LENGTH) {
        const cached = hannWindowCache.get(length);
        if (cached) {
            return cached;
        }
        const window = buildHannWindow(length);
        hannWindowCache.set(length, window);
        return window;
    }
    return buildHannWindow(length);
}

function bitReversePermute(real: Float64Array, imag: Float64Array): void {
    const n = real.length;
    let j = 0;
    for (let i = 1; i < n; i++) {
        let bit = n >> 1;
        while ((j & bit) !== 0) {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;

        if (i < j) {
            const tmpR = real[i] ?? 0;
            real[i] = real[j] ?? 0;
            real[j] = tmpR;

            const tmpI = imag[i] ?? 0;
            imag[i] = imag[j] ?? 0;
            imag[j] = tmpI;
        }
    }
}

function runRadix2FftInPlace(real: Float64Array, imag: Float64Array): void {
    const n = real.length;
    bitReversePermute(real, imag);

    for (let size = 2; size <= n; size <<= 1) {
        const halfSize = size >> 1;
        const angleStep = (-2 * Math.PI) / size;
        const wStepR = Math.cos(angleStep);
        const wStepI = Math.sin(angleStep);

        for (let start = 0; start < n; start += size) {
            let wR = 1;
            let wI = 0;

            for (let k = 0; k < halfSize; k++) {
                const evenIndex = start + k;
                const oddIndex = evenIndex + halfSize;

                const oddR = real[oddIndex] ?? 0;
                const oddI = imag[oddIndex] ?? 0;

                const tR = wR * oddR - wI * oddI;
                const tI = wR * oddI + wI * oddR;

                const evenR = real[evenIndex] ?? 0;
                const evenI = imag[evenIndex] ?? 0;

                real[evenIndex] = evenR + tR;
                imag[evenIndex] = evenI + tI;
                real[oddIndex] = evenR - tR;
                imag[oddIndex] = evenI - tI;

                const nextWR = wR * wStepR - wI * wStepI;
                wI = wR * wStepI + wI * wStepR;
                wR = nextWR;
            }
        }
    }
}

export type ComputeFrameMagnitudeSpectrumInput = {
    readonly channel: Float32Array;
    readonly offset: number;
    readonly windowLength: number;
    readonly fftSize: number;
};

function computeFiniteMean(channel: Float32Array, validStart: number, validEnd: number): number {
    let sum = 0;
    for (let index = validStart; index < validEnd; index++) {
        const sample = channel[index] ?? 0;
        if (Number.isFinite(sample)) {
            sum += sample;
        }
    }
    return sum / (validEnd - validStart);
}

type FillWindowedRealInput = {
    readonly channel: Float32Array;
    readonly offset: number;
    readonly validStart: number;
    readonly validCount: number;
    readonly effectiveWindow: number;
    readonly mean: number;
    readonly fftSize: number;
};

function fillWindowedReal({
    channel,
    offset,
    validStart,
    validCount,
    effectiveWindow,
    mean,
    fftSize,
}: FillWindowedRealInput): Float64Array {
    const real = new Float64Array(fftSize);
    const window = getHannWindow(effectiveWindow);
    const windowOffset = validStart - offset;
    for (let i = 0; i < validCount; i++) {
        const raw = channel[validStart + i] ?? 0;
        const finite = Number.isFinite(raw) ? raw : 0;
        real[windowOffset + i] = (finite - mean) * (window[windowOffset + i] ?? 0);
    }
    return real;
}

/**
 * Computes the one-sided magnitude spectrum (length `fftSize / 2 + 1`) for a
 * frame aligned to `[offset, offset + windowLength)`, zero-padded to `fftSize`.
 *
 * Non-finite samples are treated as `0`. Per-frame DC mean is removed over the
 * real samples in `[offset, offset + windowLength)` that fall within
 * `[0, channel.length)`. The full `windowLength` Hann window is applied at its
 * aligned position so COLA-overlapping frames weight every sample uniformly.
 */
export function computeFrameMagnitudeSpectrum({
    channel,
    offset,
    windowLength,
    fftSize,
}: ComputeFrameMagnitudeSpectrumInput): Float64Array {
    if (!isPowerOfTwo(fftSize)) {
        throw new RangeError(`fftSize must be a power of two >= 2, received ${fftSize}`);
    }

    const binCount = (fftSize >> 1) + 1;
    const magnitudes = new Float64Array(binCount);
    const effectiveWindow = Math.min(windowLength, fftSize);
    const validStart = Math.max(0, offset);
    const validEnd = Math.min(channel.length, offset + effectiveWindow);
    const validCount = validEnd - validStart;
    if (effectiveWindow <= 0 || validCount <= 0) {
        return magnitudes;
    }

    const mean = computeFiniteMean(channel, validStart, validEnd);
    const real = fillWindowedReal({ channel, offset, validStart, validCount, effectiveWindow, mean, fftSize });
    const imag = new Float64Array(fftSize);
    runRadix2FftInPlace(real, imag);

    for (let bin = 0; bin < binCount; bin++) {
        const mag = Math.hypot(real[bin] ?? 0, imag[bin] ?? 0);
        magnitudes[bin] = Number.isFinite(mag) ? mag : 0;
    }

    return magnitudes;
}
