import {
    convolveKaiserSinc,
    createKaiserSincWeightsCache,
    designKaiserSincFilter,
    KAISER_SINC_BLOCK_FRAMES,
    type KaiserSincWeightsAt,
    resampledFrameCount,
    sanitizePcmSample,
} from '#/utils/kaiserSincResampler';

import { type ExportAudioSource } from '../../models/ExportAudioSource';

import { readExportPcmBlock } from './readExportPcmBlock';

/** Sanitise one upstream page into the planes, averaging stereo where a single plane takes both. */
function copyPage(planes: Float64Array[], page: readonly Float32Array[], offset: number): void {
    for (const [channel, plane] of planes.entries()) {
        const sources = planes.length < page.length ? page : page.slice(channel, channel + 1);
        for (const [order, samples] of sources.entries()) {
            for (const [index, sample] of samples.entries()) {
                const at = offset + index;
                const share = sanitizePcmSample(sample) / sources.length;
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
    for (let frame = boundedFirst; frame < boundedLast; frame += KAISER_SINC_BLOCK_FRAMES) {
        const length = Math.min(KAISER_SINC_BLOCK_FRAMES, boundedLast - frame);
        // The offset is taken from `first`, so it stays exact at indices near the safe-integer limit.
        copyPage(planes, readExportPcmBlock({ source, start: frame, length }), frame - first);
    }
    return planes;
}

function resampleBlock(input: {
    source: ExportAudioSource;
    sampleRate: number;
    output: Float32Array[];
    planeCount: number;
    start: number;
    count: number;
    half: number;
    weightsAt: KaiserSincWeightsAt;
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
            output[channel]![frame] = convolveKaiserSinc(plane, base - firstBase, weights);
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
        count > KAISER_SINC_BLOCK_FRAMES ||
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
    const length = resampledFrameCount(source.length, source.sampleRate, sampleRate);
    if (!Number.isSafeInteger(length)) {
        throw new TypeError('Delivery PCM exceeds the frame limit.');
    }
    const design = designKaiserSincFilter(source.sampleRate, sampleRate);
    const weightsAt = createKaiserSincWeightsCache(design);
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
