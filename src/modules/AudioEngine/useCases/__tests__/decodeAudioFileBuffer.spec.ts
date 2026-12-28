import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';

import { decodeAudioFileBuffer } from '../decodeAudioFileBuffer';

const mocks = vi.hoisted(() => ({
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    decodeAudioData: vi.fn(),
    decodeAudioBytesWasm: vi.fn(),
    wasmDecodedToAudioBuffer: vi.fn(),
    bufferCacheSet: vi.fn(),
    offlineDecodeAudioData: vi.fn(),
    offlineRates: [] as number[],
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: mocks.logger,
}));

vi.mock('../../repositories/audioDecoding/wasmDecoding/decodeAudioBytesWasm', () => ({
    decodeAudioBytesWasm: mocks.decodeAudioBytesWasm,
}));

vi.mock('../../repositories/audioDecoding/wasmDecoding/wasmDecodedToAudioBuffer', () => ({
    wasmDecodedToAudioBuffer: mocks.wasmDecodedToAudioBuffer,
}));

const audioEngine = {
    context: {
        sampleRate: 48_000,
        createBuffer: (channels: number, length: number, sampleRate: number) =>
            MockAudioBuffer.create(channels, length, sampleRate),
        decodeAudioData: mocks.decodeAudioData,
    },
};

vi.mock('../../stores/audioBufferCache', () => ({
    audioBufferCache: { set: mocks.bufferCacheSet },
}));

function makeFile(name: string, bytes: Uint8Array<ArrayBuffer> = new Uint8Array(8)): File {
    return new File([bytes], name, { type: 'audio/wav' });
}

function makeWavHeader(sampleRate: number): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(44);
    const view = new DataView(out.buffer);
    out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    view.setUint32(4, 36, true);
    out.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
    out.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    out.set([0x64, 0x61, 0x74, 0x61], 36); // data
    view.setUint32(40, 0, true);
    return out;
}

function makeToneBuffer(sampleRate: number, hz: number, seconds = 0.2): AudioBuffer {
    const length = Math.round(sampleRate * seconds);
    const buffer = MockAudioBuffer.create(1, length, sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
        data[i] = 0.5 * Math.cos((2 * Math.PI * hz * i) / sampleRate);
    }
    return buffer;
}

describe('decodeAudioFileBuffer', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as Parameters<typeof fillAudioEngineToken>[0]);
        vi.clearAllMocks();
        mocks.offlineRates.length = 0;
        mocks.decodeAudioBytesWasm.mockResolvedValue(null);
        vi.stubGlobal(
            'OfflineAudioContext',
            class MockOfflineDecodeContext {
                sampleRate: number;
                constructor(_channels: number, _length: number, sampleRate: number) {
                    this.sampleRate = sampleRate;
                    mocks.offlineRates.push(sampleRate);
                }
                decodeAudioData = mocks.offlineDecodeAudioData;
            }
        );
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('aborts when cancellation arrives after PCM conversion before its continuation', async () => {
        const bytes = new Uint8Array(46);
        bytes.set(makeWavHeader(48_000));
        const view = new DataView(bytes.buffer);
        view.setUint32(4, 38, true);
        view.setUint32(40, 2, true);
        const controller = new AbortController();
        const original = audioEngine.context.createBuffer;
        const create = vi.spyOn(audioEngine.context, 'createBuffer').mockImplementation((...args) => {
            queueMicrotask(() => controller.abort());
            return original(...args);
        });
        try {
            await expect(
                decodeAudioFileBuffer(makeFile('pcm.wav', bytes), { signal: controller.signal })
            ).rejects.toMatchObject({ name: 'AbortError' });
            expect(mocks.decodeAudioData).not.toHaveBeenCalled();
            expect(mocks.decodeAudioBytesWasm).not.toHaveBeenCalled();
        } finally {
            create.mockRestore();
        }
    });

    it('decodes complete PCM16 at native rate and resamples only when needed', async () => {
        const bytes = new Uint8Array(48);
        bytes.set(makeWavHeader(44_100));
        const view = new DataView(bytes.buffer);
        view.setUint32(4, 40, true);
        view.setUint32(40, 4, true);
        view.setInt16(44, -32768, true);
        view.setInt16(46, 20000, true);
        mocks.offlineDecodeAudioData.mockResolvedValue(makeToneBuffer(44_100, 1000, 0.1));
        const result = await decodeAudioFileBuffer(makeFile('audio.bin', bytes));
        expect(result.sampleRate).toBe(48_000);
        expect(result.length).toBe(4_800);
        expect(mocks.decodeAudioData).not.toHaveBeenCalled();
        expect(mocks.offlineDecodeAudioData).toHaveBeenCalledOnce();
    });

    it('returns the Web Audio result without writing it to the project cache', async () => {
        const webBuffer = { duration: 2, sampleRate: 48_000, length: 96_000, numberOfChannels: 2 } as AudioBuffer;
        mocks.decodeAudioData.mockResolvedValue(webBuffer);

        const result = await decodeAudioFileBuffer(makeFile('song.wav'));

        expect(mocks.decodeAudioData).toHaveBeenCalledWith(expect.any(ArrayBuffer));
        expect(mocks.offlineRates).toEqual([]);
        expect(mocks.decodeAudioBytesWasm).not.toHaveBeenCalled();
        expect(result).toBe(webBuffer);
        expect(mocks.bufferCacheSet).not.toHaveBeenCalled();
    });

    it.each([44_100, 88_200, 96_000])(
        'decodes %i Hz WAV at its container rate and converts once to 48 kHz',
        async (sourceRate) => {
            const decodedNative = makeToneBuffer(sourceRate, 1000, 0.25);
            mocks.offlineDecodeAudioData.mockResolvedValue(decodedNative);

            const result = await decodeAudioFileBuffer(makeFile(`tone-${sourceRate}.wav`, makeWavHeader(sourceRate)));

            expect(mocks.offlineRates).toEqual([sourceRate]);
            expect(mocks.decodeAudioData).not.toHaveBeenCalled();
            expect(result.sampleRate).toBe(48_000);
            expect(result.length).toBe(Math.round((decodedNative.length * 48_000) / sourceRate));
            expect(mocks.bufferCacheSet).not.toHaveBeenCalled();
        }
    );

    it('decodes a 48 kHz WAV directly on the engine context without creating an OfflineAudioContext', async () => {
        const webBuffer = makeToneBuffer(48_000, 1000, 0.1);
        mocks.decodeAudioData.mockResolvedValue(webBuffer);

        const result = await decodeAudioFileBuffer(makeFile('native-48k.wav', makeWavHeader(48_000)));

        expect(mocks.offlineRates).toEqual([]);
        expect(mocks.decodeAudioData).toHaveBeenCalledTimes(1);
        expect(result).toBe(webBuffer);
    });

    it('falls back to the engine context when the native-rate decode context has no decoder', async () => {
        vi.stubGlobal(
            'OfflineAudioContext',
            class MockOfflineDecodeContextWithoutDecoder {
                sampleRate: number;
                constructor(_channels: number, _length: number, sampleRate: number) {
                    this.sampleRate = sampleRate;
                }
            }
        );
        const webBuffer = makeToneBuffer(44_100, 1000, 0.1);
        mocks.decodeAudioData.mockResolvedValue(webBuffer);

        const result = await decodeAudioFileBuffer(makeFile('native-44k.wav', makeWavHeader(44_100)));

        expect(mocks.decodeAudioData).toHaveBeenCalledTimes(1);
        expect(mocks.decodeAudioBytesWasm).not.toHaveBeenCalled();
        expect(result.sampleRate).toBe(48_000);
        expect(result.length).toBe(Math.round((webBuffer.length * 48_000) / 44_100));
    });

    it.each([44_100, 96_000])('converts Symphonia WASM fallback output from %i Hz to 48 kHz', async (sourceRate) => {
        mocks.decodeAudioData.mockRejectedValue(new Error('unsupported codec'));
        const wasmBuffer = makeToneBuffer(sourceRate, 1000, 0.1);
        mocks.decodeAudioBytesWasm.mockResolvedValue({
            interleaved: new Float32Array(wasmBuffer.length),
            sampleRate: sourceRate,
            channels: 1,
            totalFrames: wasmBuffer.length,
        });
        mocks.wasmDecodedToAudioBuffer.mockReturnValue(wasmBuffer);

        const result = await decodeAudioFileBuffer(makeFile(`song-${sourceRate}.flac`));

        expect(result.sampleRate).toBe(48_000);
        expect(result.length).toBe(Math.round((wasmBuffer.length * 48_000) / sourceRate));
    });

    it('throws AbortError without calling WASM fallback when cancelled', async () => {
        const controller = new AbortController();
        controller.abort();

        await expect(
            decodeAudioFileBuffer(makeFile('song.wav', makeWavHeader(44_100)), { signal: controller.signal })
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(mocks.decodeAudioData).not.toHaveBeenCalled();
        expect(mocks.offlineDecodeAudioData).not.toHaveBeenCalled();
        expect(mocks.decodeAudioBytesWasm).not.toHaveBeenCalled();

        let keepGoing = true;
        mocks.decodeAudioData.mockImplementation(async () => {
            keepGoing = false;
            throw new DOMException('aborted', 'AbortError');
        });
        await expect(
            decodeAudioFileBuffer(makeFile('song.wav'), { shouldContinue: () => keepGoing })
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(mocks.decodeAudioBytesWasm).not.toHaveBeenCalled();
    });

    it('falls back to Symphonia WASM without writing the decoded buffer to the project cache', async () => {
        const webError = new Error('unsupported browser codec');
        const wasmDecoded = {
            interleaved: new Float32Array([0.1, 0.5, 0.2, 0.6]),
            sampleRate: 48_000,
            channels: 2,
            totalFrames: 2,
        };
        const wasmBuffer = { duration: 2, sampleRate: 48_000, length: 96_000, numberOfChannels: 2 } as AudioBuffer;
        mocks.decodeAudioData.mockRejectedValue(webError);
        mocks.decodeAudioBytesWasm.mockResolvedValue(wasmDecoded);
        mocks.wasmDecodedToAudioBuffer.mockReturnValue(wasmBuffer);

        const result = await decodeAudioFileBuffer(makeFile('song.flac'));

        expect(mocks.decodeAudioBytesWasm).toHaveBeenCalledWith(expect.any(ArrayBuffer));
        expect(mocks.wasmDecodedToAudioBuffer).toHaveBeenCalledWith(wasmDecoded, expect.anything());
        expect(result).toBe(wasmBuffer);
        expect(mocks.bufferCacheSet).not.toHaveBeenCalled();
        expect(mocks.logger.warn).toHaveBeenCalledWith(
            '[decodeAudioFile] Web Audio decode failed for "song.flac" — trying Symphonia WASM decoder:',
            webError
        );
    });

    it('re-reads the File after Web Audio detaches its input before rejecting', async () => {
        const webError = new Error('unsupported browser codec');
        const firstInput = new ArrayBuffer(4);
        const secondInput = new ArrayBuffer(4);
        new Uint8Array(firstInput).set([1, 2, 3, 4]);
        new Uint8Array(secondInput).set([5, 6, 7, 8]);

        const file = makeFile('song.flac');
        const arrayBuffer = vi
            .spyOn(file, 'arrayBuffer')
            .mockResolvedValueOnce(firstInput)
            .mockResolvedValueOnce(secondInput);
        const wasmDecoded = {
            interleaved: new Float32Array([0.1, 0.5, 0.2, 0.6]),
            sampleRate: 48_000,
            channels: 2,
            totalFrames: 2,
        };
        const wasmBuffer = { duration: 2, sampleRate: 48_000, length: 96_000, numberOfChannels: 2 } as AudioBuffer;
        let webAudioInput: ArrayBuffer | undefined;
        let wasmInput: ArrayBuffer | undefined;
        mocks.decodeAudioData.mockImplementation((input: ArrayBuffer) => {
            webAudioInput = input;
            structuredClone(input, { transfer: [input] });
            return Promise.reject(webError);
        });
        mocks.decodeAudioBytesWasm.mockImplementation((input: ArrayBuffer) => {
            wasmInput = input;
            return Promise.resolve(wasmDecoded);
        });
        mocks.wasmDecodedToAudioBuffer.mockReturnValue(wasmBuffer);

        const result = await decodeAudioFileBuffer(file);

        expect(arrayBuffer).toHaveBeenCalledTimes(2);
        expect(webAudioInput).toBe(firstInput);
        expect(firstInput.byteLength).toBe(0);
        expect(wasmInput).toBe(secondInput);
        expect(wasmInput).not.toBe(firstInput);
        if (wasmInput === undefined) {
            throw new Error('WASM decoder did not receive an ArrayBuffer');
        }
        expect(new Uint8Array(wasmInput)).toEqual(new Uint8Array([5, 6, 7, 8]));
        expect(result).toBe(wasmBuffer);
        expect(mocks.bufferCacheSet).not.toHaveBeenCalled();
    });

    it('throws a DecodeError when both browser decoders reject the file', async () => {
        const webError = new Error('unsupported browser codec');
        mocks.decodeAudioData.mockRejectedValue(webError);

        await expect(decodeAudioFileBuffer(makeFile('broken.flac'))).rejects.toMatchObject({
            _tag: 'Decode',
            message: 'Unable to decode "broken.flac" — format not supported.',
        });

        expect(mocks.logger.warn).toHaveBeenCalledWith(
            '[decodeAudioFile] Web Audio decode failed for "broken.flac" — trying Symphonia WASM decoder:',
            webError
        );
        expect(mocks.bufferCacheSet).not.toHaveBeenCalled();
    });

    it('propagates a non-abort resampling failure after Web Audio succeeds without invoking WASM fallback', async () => {
        const decodedNative = makeToneBuffer(44_100, 1000, 0.1);
        mocks.offlineDecodeAudioData.mockResolvedValue(decodedNative);
        const resampleError = new Error('createBuffer out of memory');
        const createBufferSpy = vi.spyOn(audioEngine.context, 'createBuffer').mockImplementationOnce(() => {
            throw resampleError;
        });

        await expect(decodeAudioFileBuffer(makeFile('resample-fail.wav', makeWavHeader(44_100)))).rejects.toBe(
            resampleError
        );
        expect(mocks.decodeAudioBytesWasm).not.toHaveBeenCalled();
        createBufferSpy.mockRestore();
    });

    it('invalidates the cached decode context when globalThis.OfflineAudioContext is replaced', async () => {
        const secondRates: number[] = [];
        const secondDecode = vi.fn().mockResolvedValue(makeToneBuffer(44_100, 1000, 0.05));
        mocks.offlineDecodeAudioData.mockResolvedValue(makeToneBuffer(44_100, 1000, 0.05));

        await decodeAudioFileBuffer(makeFile('first-44k.wav', makeWavHeader(44_100)));
        expect(mocks.offlineRates).toEqual([44_100]);

        vi.stubGlobal(
            'OfflineAudioContext',
            class ReplacementOfflineDecodeContext {
                sampleRate: number;
                constructor(_channels: number, _length: number, sampleRate: number) {
                    this.sampleRate = sampleRate;
                    secondRates.push(sampleRate);
                }
                decodeAudioData = secondDecode;
            }
        );

        await decodeAudioFileBuffer(makeFile('second-44k.wav', makeWavHeader(44_100)));
        expect(secondRates).toEqual([44_100]);
        expect(secondDecode).toHaveBeenCalledTimes(1);
    });
});
