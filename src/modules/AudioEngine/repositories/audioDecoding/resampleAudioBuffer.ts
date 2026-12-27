import {
    convolveKaiserSinc,
    createKaiserSincWeightsCache,
    designKaiserSincFilter,
    KAISER_SINC_BLOCK_FRAMES,
    resampledFrameCount,
    sanitizePcmSample,
} from '#/utils/kaiserSincResampler';

const BLOCKS_PER_YIELD = 4;
const TIME_SLICE_MS = 12;

type ResampleAudioBufferInput = {
    buffer: AudioBuffer;
    targetSampleRate: number;
    createBuffer: (channels: number, length: number, sampleRate: number) => AudioBuffer;
    signal?: AbortSignal;
    shouldContinue?: () => boolean;
    yieldToMainThread?: () => Promise<void>;
};

function createAbortError(): Error {
    if (typeof DOMException === 'function') {
        return new DOMException('Audio resampling aborted', 'AbortError');
    }
    const error = new Error('Audio resampling aborted');
    error.name = 'AbortError';
    return error;
}

function assertNotAborted(signal?: AbortSignal, shouldContinue?: () => boolean): void {
    if (signal?.aborted || shouldContinue?.() === false) {
        throw createAbortError();
    }
}

function defaultYieldToMainThread(): Promise<void> {
    return new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
    });
}

function readNowMs(): number {
    return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function ensurePlaneCapacity(planes: Float64Array[], channelCount: number, size: number): Float64Array[] {
    const firstPlane = planes[0];
    if (firstPlane && firstPlane.length >= size) {
        return planes;
    }
    return Array.from({ length: channelCount }, () => new Float64Array(size));
}

function fillPlanes(input: {
    planes: Float64Array[];
    inputChannels: readonly Float32Array[];
    first: number;
    size: number;
    inputLength: number;
}): void {
    const { planes, inputChannels, first, size, inputLength } = input;
    const boundedFirst = Math.max(0, first);
    const boundedLast = Math.min(inputLength, first + size);
    for (let ch = 0; ch < planes.length; ch++) {
        const plane = planes[ch];
        const source = inputChannels[ch];
        if (!plane || !source) {
            continue;
        }
        plane.fill(0, 0, size);
        for (let srcFrame = boundedFirst; srcFrame < boundedLast; srcFrame++) {
            plane[srcFrame - first] = sanitizePcmSample(source[srcFrame] ?? 0);
        }
    }
}

function convolveBlock(input: {
    planes: readonly Float64Array[];
    outputChannels: readonly Float32Array[];
    start: number;
    count: number;
    firstBase: number;
    positionOf: (frame: number) => number;
    weightsAt: ReturnType<typeof createKaiserSincWeightsCache>;
}): void {
    const { planes, outputChannels, start, count, firstBase, positionOf, weightsAt } = input;
    for (let frame = 0; frame < count; frame++) {
        const position = positionOf(start + frame);
        const base = Math.floor(position);
        const weights = weightsAt(position - base);
        const offset = base - firstBase;
        for (let ch = 0; ch < planes.length; ch++) {
            const plane = planes[ch];
            const output = outputChannels[ch];
            if (plane && output) {
                output[start + frame] = convolveKaiserSinc(plane, offset, weights);
            }
        }
    }
}

/**
 * Convert an AudioBuffer to `targetSampleRate` using the shared band-limited
 * Kaiser-windowed sinc kernel, yielding periodically so long imports stay
 * responsive and can be cancelled mid-conversion.
 */
export async function resampleAudioBuffer(input: ResampleAudioBufferInput): Promise<AudioBuffer> {
    const {
        buffer,
        targetSampleRate,
        createBuffer,
        signal,
        shouldContinue,
        yieldToMainThread = defaultYieldToMainThread,
    } = input;

    assertNotAborted(signal, shouldContinue);

    if (buffer.sampleRate === targetSampleRate || buffer.length === 0) {
        return buffer;
    }

    const inputRate = buffer.sampleRate;
    const inputLength = buffer.length;
    const outputLength = resampledFrameCount(inputLength, inputRate, targetSampleRate);
    if (!Number.isSafeInteger(outputLength) || outputLength < 0) {
        throw new TypeError('Resampled audio buffer exceeds the frame limit.');
    }

    const channelCount = buffer.numberOfChannels;
    const outputBuffer = createBuffer(channelCount, outputLength, targetSampleRate);
    if (outputLength === 0) {
        return outputBuffer;
    }

    const design = designKaiserSincFilter(inputRate, targetSampleRate);
    const weightsAt = createKaiserSincWeightsCache(design);
    const inputChannels = Array.from({ length: channelCount }, (_, ch) => buffer.getChannelData(ch));
    const outputChannels = Array.from({ length: channelCount }, (_, ch) => outputBuffer.getChannelData(ch));
    function positionOf(frame: number): number {
        return (frame * inputRate) / targetSampleRate;
    }

    let planes: Float64Array[] = [];
    let blocksSinceYield = 0;
    let sliceStart = readNowMs();

    for (let start = 0; start < outputLength; start += KAISER_SINC_BLOCK_FRAMES) {
        assertNotAborted(signal, shouldContinue);

        const count = Math.min(KAISER_SINC_BLOCK_FRAMES, outputLength - start);
        const firstBase = Math.floor(positionOf(start));
        const lastBase = Math.floor(positionOf(start + count - 1));
        const first = firstBase - design.half + 1;
        const size = lastBase - firstBase + 2 * design.half;

        planes = ensurePlaneCapacity(planes, channelCount, size);
        fillPlanes({ planes, inputChannels, first, size, inputLength });
        convolveBlock({ planes, outputChannels, start, count, firstBase, positionOf, weightsAt });

        blocksSinceYield++;
        const hasMoreBlocks = start + count < outputLength;
        if (hasMoreBlocks && (blocksSinceYield >= BLOCKS_PER_YIELD || readNowMs() - sliceStart >= TIME_SLICE_MS)) {
            await yieldToMainThread();
            blocksSinceYield = 0;
            sliceStart = readNowMs();
        }
    }

    return outputBuffer;
}
