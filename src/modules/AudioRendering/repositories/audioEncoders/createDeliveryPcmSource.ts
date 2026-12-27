import { type ExportAudioSource } from '../../models/ExportAudioSource';

import { readExportPcmBlock } from './readExportPcmBlock';

const MAX_BLOCK = 4096;
const PASSBAND_FRACTION = 20000 / 22050;
const ATTENUATION_DB = 105;
// Kaiser's design formulas give the window shape and length for this attenuation. The stopband,
// not the cutoff, sits at the lower rate's Nyquist so the transition band cannot alias or image.
const KAISER_BETA = 0.1102 * (ATTENUATION_DB - 8.7);

type FilterDesign = {
    /** Taps on each side of the output position. */
    half: number;
    /** Sinc cutoff as a fraction of the input Nyquist. */
    cutoff: number;
    windowPeak: number;
};

type WeightsAt = (phase: number) => Float64Array;

function finite(sample: number): number {
    return Number.isFinite(sample) ? sample : 0;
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

function designFilter(inputRate: number, outputRate: number): FilterDesign {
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
function createWeights(design: FilterDesign, phase: number): Float64Array {
    const { half, cutoff, windowPeak } = design;
    return Float64Array.from({ length: 2 * half }, (_, index) => {
        const distance = index - half + 1 - phase;
        const window = besselI0(KAISER_BETA * Math.sqrt(Math.max(0, 1 - (distance / half) ** 2)));
        return (cutoff * sinc(cutoff * distance) * window) / windowPeak;
    });
}

function createWeightsCache(design: FilterDesign): WeightsAt {
    // Absolute-position rounding gives multiple binary fractions per rational phase. Keep
    // those exact, retaining at most one bounded block's weights across channels and replays.
    const cache = new Map<number, Float64Array>();
    return (phase) => {
        const cached = cache.get(phase);
        if (cached) {
            return cached;
        }
        const weights = createWeights(design, phase);
        if (cache.size === MAX_BLOCK) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) {
                cache.delete(oldest);
            }
        }
        cache.set(phase, weights);
        return weights;
    };
}

/** Sanitise one upstream page into the planes, averaging stereo where a single plane takes both. */
function copyPage(planes: Float64Array[], page: readonly Float32Array[], offset: number): void {
    for (const [channel, plane] of planes.entries()) {
        const sources = planes.length < page.length ? page : page.slice(channel, channel + 1);
        for (const [order, samples] of sources.entries()) {
            for (const [index, sample] of samples.entries()) {
                const at = offset + index;
                const share = finite(sample) / sources.length;
                plane[at] = order === 0 ? share : plane[at]! + share;
            }
        }
    }
}

/** Source frames `first .. first + size`, zero outside the source, read in bounded pages. */
function readPlanes(input: {
    source: ExportAudioSource;
    planeCount: number;
    first: number;
    size: number;
}): Float64Array[] {
    const { source, planeCount, first, size } = input;
    const planes = Array.from({ length: planeCount }, () => new Float64Array(size));
    const boundedFirst = Math.max(0, first);
    const boundedLast = Math.min(source.length, first + size);
    for (let frame = boundedFirst; frame < boundedLast; frame += MAX_BLOCK) {
        const length = Math.min(MAX_BLOCK, boundedLast - frame);
        // The offset is taken from `first`, so it stays exact at indices near the safe-integer limit.
        copyPage(planes, readExportPcmBlock({ source, start: frame, length }), frame - first);
    }
    return planes;
}

function weightedSum(plane: Float64Array, offset: number, weights: Float64Array): number {
    let sum = 0;
    for (let tap = 0; tap < weights.length; tap++) {
        sum += plane[offset + tap]! * weights[tap]!;
    }
    return sum;
}

function resampleBlock(input: {
    source: ExportAudioSource;
    sampleRate: number;
    output: Float32Array[];
    planeCount: number;
    start: number;
    count: number;
    half: number;
    weightsAt: WeightsAt;
}): void {
    const { source, sampleRate, output, planeCount, start, count, half, weightsAt } = input;
    const positionOf = (frame: number) => (frame * source.sampleRate) / sampleRate;
    const firstBase = Math.floor(positionOf(start));
    const lastBase = Math.floor(positionOf(start + count - 1));
    const planes = readPlanes({
        source,
        planeCount,
        first: firstBase - half + 1,
        size: lastBase - firstBase + 2 * half,
    });
    for (let frame = 0; frame < count; frame++) {
        const position = positionOf(start + frame);
        const base = Math.floor(position);
        const weights = weightsAt(position - base);
        for (const [channel, plane] of planes.entries()) {
            output[channel]![frame] = weightedSum(plane, base - firstBase, weights);
        }
    }
}

function assertValidInput(source: ExportAudioSource, sampleRate: number): void {
    if (
        !Number.isSafeInteger(source.length) ||
        source.length < 0 ||
        !Number.isFinite(source.sampleRate) ||
        source.sampleRate <= 0 ||
        !Number.isFinite(sampleRate) ||
        sampleRate <= 0 ||
        !Number.isSafeInteger(source.numberOfChannels) ||
        source.numberOfChannels < 1
    ) {
        throw new Error('Invalid delivery PCM source.');
    }
}

function assertSupportedConversion(source: ExportAudioSource, sampleRate: number, channels: number): void {
    if (
        ![44100, 48000, 88200, 96000].includes(source.sampleRate) ||
        ![44100, 48000, 88200, 96000].includes(sampleRate) ||
        (source.numberOfChannels !== 1 && source.numberOfChannels !== 2) ||
        (channels !== 1 && channels !== 2)
    ) {
        throw new Error('Unsupported delivery PCM conversion.');
    }
}

function assertValidWindow(start: number, count: number, length: number): void {
    if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(count) ||
        !Number.isSafeInteger(start + count) ||
        count < 0 ||
        count > MAX_BLOCK ||
        start < 0 ||
        start + count > length
    ) {
        throw new Error('Invalid bounded delivery PCM window.');
    }
}

/** Replayable target PCM. Absolute rational phase makes block partitioning immaterial. */
export function createDeliveryPcmSource(input: {
    source: ExportAudioSource;
    sampleRate: number;
    channels: number;
}): ExportAudioSource {
    const { source, sampleRate, channels } = input;
    assertValidInput(source, sampleRate);
    if (sampleRate === source.sampleRate && channels === source.numberOfChannels) {
        return source;
    }
    assertSupportedConversion(source, sampleRate, channels);
    const length = Math.round((source.length * sampleRate) / source.sampleRate);
    if (!Number.isSafeInteger(length)) {
        throw new TypeError('Delivery PCM exceeds the frame limit.');
    }
    const design = designFilter(source.sampleRate, sampleRate);
    const weightsAt = createWeightsCache(design);
    // Fewer planes than outputs means the outputs are identical, so each convolution runs once.
    const planeCount = Math.min(channels, source.numberOfChannels);
    return {
        length,
        numberOfChannels: channels,
        sampleRate,
        gain: source.gain,
        setPeak: source.setPeak,
        readChannels(start, count) {
            assertValidWindow(start, count, length);
            const output = Array.from({ length: channels }, () => new Float32Array(count));
            if (count === 0 || source.length === 0) {
                return output;
            }
            if (sampleRate === source.sampleRate) {
                const planes = readPlanes({ source, planeCount, first: start, size: count });
                for (const [channel, plane] of planes.entries()) {
                    output[channel]!.set(plane);
                }
            } else {
                const { half } = design;
                resampleBlock({ source, sampleRate, output, planeCount, start, count, half, weightsAt });
            }
            for (const duplicate of output.slice(planeCount)) {
                duplicate.set(output[0]!);
            }
            return output;
        },
    };
}
