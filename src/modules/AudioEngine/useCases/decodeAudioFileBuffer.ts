import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import { readAudioContainerSampleRate } from '#/utils/readAudioContainerSampleRate';

import { createDecodeError } from '../errors/DecodeError';
import { resampleAudioBuffer } from '../repositories/audioDecoding/resampleAudioBuffer';
import { decodeAudioBytesWasm } from '../repositories/audioDecoding/wasmDecoding/decodeAudioBytesWasm';
import { wasmDecodedToAudioBuffer } from '../repositories/audioDecoding/wasmDecoding/wasmDecodedToAudioBuffer';

import { decodePcm16Wav } from './decodePcm16Wav';
import { AudioEngineToken } from './engineAccess/audioEngineToken';
import { getDecodeContextForRate } from './getDecodeContextForRate';

type DecodeAudioFileBufferOptions = {
    signal?: AbortSignal;
    shouldContinue?: () => boolean;
};

function createAbortError(): Error {
    if (typeof DOMException === 'function') {
        return new DOMException('Audio decode aborted', 'AbortError');
    }
    const error = new Error('Audio decode aborted');
    error.name = 'AbortError';
    return error;
}

function isAbortError(error: unknown): boolean {
    return (
        ((typeof DOMException === 'function' && error instanceof DOMException) || error instanceof Error) &&
        error.name === 'AbortError'
    );
}

function assertNotAborted(options?: DecodeAudioFileBufferOptions): void {
    if (options?.signal?.aborted || options?.shouldContinue?.() === false) {
        throw createAbortError();
    }
}

async function resampleIfNeeded(input: {
    buffer: AudioBuffer;
    ctx: AudioContext;
    targetSampleRate: number;
    options?: DecodeAudioFileBufferOptions;
}): Promise<AudioBuffer> {
    const { buffer, ctx, targetSampleRate, options } = input;
    const hasTargetRate = Number.isFinite(targetSampleRate) && targetSampleRate > 0;
    if (!hasTargetRate || buffer.sampleRate === targetSampleRate) {
        return buffer;
    }
    return resampleAudioBuffer({
        buffer,
        targetSampleRate,
        createBuffer: (channels, length, sampleRate) => ctx.createBuffer(channels, length, sampleRate),
        signal: options?.signal,
        shouldContinue: options?.shouldContinue,
    });
}

function selectDecodeContext(
    ctx: AudioContext,
    fileBytes: ArrayBuffer,
    targetSampleRate: number
): AudioContext | OfflineAudioContext {
    const containerSampleRate = readAudioContainerSampleRate(new Uint8Array(fileBytes));
    const hasTargetRate = Number.isFinite(targetSampleRate) && targetSampleRate > 0;
    if (containerSampleRate === null || !hasTargetRate || containerSampleRate === targetSampleRate) {
        return ctx;
    }
    const decodeContext = getDecodeContextForRate(containerSampleRate);
    if (decodeContext === null || typeof Reflect.get(decodeContext, 'decodeAudioData') !== 'function') {
        // A hosted/test context may expose the constructor without a decoder; the
        // live context remains the decoder of record.
        return ctx;
    }
    return decodeContext;
}

/**
 * Decode an audio file without assigning project identity or caching the result.
 *
 * Files at another sample rate are decoded at their container's native rate when
 * possible and converted once to the project context's rate using the shared
 * Kaiser-windowed sinc resampler. Symphonia-powered WASM handles codecs that
 * the browser cannot decode, converting to the project rate as well.
 */
export const decodeAudioFileBuffer = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        async function decodeAudioFileBuffer(file: File, options?: DecodeAudioFileBufferOptions): Promise<AudioBuffer> {
            assertNotAborted(options);
            const ctx = audioEngine.context;
            const targetSampleRate = ctx.sampleRate;
            const fileBytes = await file.arrayBuffer();
            assertNotAborted(options);

            const pcm = decodePcm16Wav(fileBytes, ctx, options);
            if (pcm !== null) {
                const buffer = await pcm;
                assertNotAborted(options);
                return buffer;
            }

            const decodeCtx = selectDecodeContext(ctx, fileBytes, targetSampleRate);
            let decoded: AudioBuffer | undefined;
            try {
                decoded = await decodeCtx.decodeAudioData(fileBytes);
            } catch (error) {
                if (isAbortError(error)) {
                    throw error;
                }
                assertNotAborted(options);
                logger.warn(
                    `[decodeAudioFile] Web Audio decode failed for "${file.name}" — trying Symphonia WASM decoder:`,
                    error
                );
            }

            if (decoded !== undefined) {
                assertNotAborted(options);
                return resampleIfNeeded({ buffer: decoded, ctx, targetSampleRate, options });
            }

            // decodeAudioData detaches its input, so re-read the File for the WASM fallback.
            const wasmBytes = await file.arrayBuffer();
            assertNotAborted(options);
            const wasmDecoded = await decodeAudioBytesWasm(wasmBytes);
            assertNotAborted(options);
            if (!wasmDecoded) {
                throw createDecodeError(`Unable to decode "${file.name}" — format not supported.`);
            }

            const wasmBuffer = wasmDecodedToAudioBuffer(wasmDecoded, ctx);
            return resampleIfNeeded({ buffer: wasmBuffer, ctx, targetSampleRate, options });
        }
);
