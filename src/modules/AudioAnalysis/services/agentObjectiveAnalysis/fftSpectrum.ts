import FFT from 'fft.js';

/**
 * Hann-windowed FFT over one frame of real audio samples, with its own DC mean
 * removed over real samples before the window is applied.
 *
 * A measurement pass creates one workspace for its FFT size and reuses its
 * windowed input and complex output for every frame, so the size's twiddle
 * table is built once per pass rather than once per frame. Each call returns a
 * one-sided magnitude spectrum (length `fftSize / 2 + 1`). Nothing here reads
 * or writes a Meyda singleton.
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

/** The part of the library instance this module uses. */
type RealFft = {
    readonly realTransform: (out: Float64Array, data: Float64Array) => void;
};

/**
 * Scratch owned by one measurement pass. The same instance is called frame
 * after frame, sequentially; it holds no results between calls.
 */
export type FrameMagnitudeSpectrumWorkspace = {
    readonly fft: RealFft;
    readonly windowed: Float64Array;
    readonly complex: Float64Array;
};

export function createFrameMagnitudeSpectrumWorkspace(fftSize: number): FrameMagnitudeSpectrumWorkspace {
    if (!isPowerOfTwo(fftSize)) {
        throw new RangeError(`fftSize must be a power of two >= 2, received ${fftSize}`);
    }
    return {
        fft: new FFT(fftSize),
        windowed: new Float64Array(fftSize),
        complex: new Float64Array(fftSize * 2),
    };
}

export type ComputeFrameMagnitudeSpectrumInput = {
    readonly channel: Float32Array;
    readonly offset: number;
    readonly windowLength: number;
    readonly fftSize: number;
};

/**
 * Fills the workspace's windowed input from `[offset, offset + windowLength)`
 * (zero-padding outside the channel), transforms it, and returns the number of
 * magnitude bins `workspace.complex` holds, or `null` when the frame reads no
 * samples at all.
 */
function transformFrame(
    { channel, offset, windowLength, fftSize }: ComputeFrameMagnitudeSpectrumInput,
    workspace: FrameMagnitudeSpectrumWorkspace
): number | null {
    if (workspace.windowed.length !== fftSize) {
        throw new RangeError(`Expected a workspace for FFT size ${fftSize}`);
    }
    const effectiveWindow = Math.min(windowLength, fftSize);
    if (effectiveWindow <= 0) {
        return null;
    }
    const validStart = Math.max(0, offset);
    const validEnd = Math.min(channel.length, offset + effectiveWindow);
    const validCount = validEnd - validStart;
    if (validCount <= 0) {
        return null;
    }

    let sum = 0;
    for (let index = validStart; index < validEnd; index++) {
        const sample = channel[index] ?? 0;
        if (Number.isFinite(sample)) {
            sum += sample;
        }
    }
    const mean = sum / validCount;

    const window = getHannWindow(effectiveWindow);
    const windowed = workspace.windowed;
    windowed.fill(0);
    const windowOffset = validStart - offset;
    for (let index = 0; index < validCount; index++) {
        const sample = channel[validStart + index] ?? 0;
        const finite = Number.isFinite(sample) ? sample : 0;
        windowed[windowOffset + index] = (finite - mean) * (window[windowOffset + index] ?? 0);
    }

    workspace.fft.realTransform(workspace.complex, windowed);
    return (fftSize >> 1) + 1;
}

function finiteMagnitude(spectrum: Float64Array, bin: number): number {
    const real = spectrum[2 * bin] ?? 0;
    const imaginary = spectrum[2 * bin + 1] ?? 0;
    const magnitude = Math.sqrt(real * real + imaginary * imaginary);
    return Number.isFinite(magnitude) ? magnitude : 0;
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
export function computeFrameMagnitudeSpectrum(
    input: ComputeFrameMagnitudeSpectrumInput,
    workspace: FrameMagnitudeSpectrumWorkspace
): Float64Array {
    const { fftSize } = input;
    const binCount = (fftSize >> 1) + 1;
    const magnitudes = new Float64Array(binCount);
    if (transformFrame(input, workspace) === null) {
        return magnitudes;
    }
    for (let bin = 0; bin < binCount; bin++) {
        magnitudes[bin] = finiteMagnitude(workspace.complex, bin);
    }
    return magnitudes;
}

/**
 * Adds the frame's magnitude spectrum into `target` (length `fftSize / 2 + 1`)
 * and returns the total magnitude it added, so a caller that only needs the
 * summed spectrum does not allocate a per-channel spectrum.
 */
export function addFrameMagnitudeSpectrum(
    target: Float64Array,
    input: ComputeFrameMagnitudeSpectrumInput,
    workspace: FrameMagnitudeSpectrumWorkspace
): number {
    const binCount = (input.fftSize >> 1) + 1;
    let total = 0;
    if (transformFrame(input, workspace) === null) {
        return total;
    }
    for (let bin = 0; bin < binCount; bin++) {
        const magnitude = finiteMagnitude(workspace.complex, bin);
        target[bin] = (target[bin] ?? 0) + magnitude;
        total += magnitude;
    }
    return total;
}
