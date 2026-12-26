import { addPitchBendsToNoteEvents, noteFramesToTime, outputToNotesPoly } from '@spotify/basic-pitch';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { polyphonicAudioToMidi } from '../polyphonicAudioToMidi';

const releaseGate = vi.hoisted(() => ({ basicPitch: true }));
const sourceAuthority = vi.hoisted(() => ({ revision: 'source-revision' }));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    settlePendingProjectWritesAndCaptureRevision: () => sourceAuthority.revision,
    projectRevisionMatchesLiveIgnoringSaveWrites: (revision: string) => revision === sourceAuthority.revision,
}));
const evaluate = vi.fn<() => Promise<void>>();
const evaluationChunks = vi.hoisted(() => ({
    value: [] as Array<{ frames: number[][]; onsets: number[][]; contours: number[][] }>,
}));
const modelCalls = vi.hoisted(() => ({ inputs: [] as unknown[] }));

vi.mock('#/infra/release/modelReleaseAdmission', () => ({ MODEL_RELEASE_ADMISSION: releaseGate }));

const getAllTracksMock = vi.fn(() => [] as unknown[]);

vi.mock('#/modules/Arrangement/useCases', () => ({
    getAllTracks: () => getAllTracksMock(),
}));

const getCachedAudioBufferMock = vi.fn<(input: { bufferId: string }) => AudioBuffer | null>();
vi.mock('#/modules/AudioEngine/useCases', () => ({
    getCachedAudioBuffer: (input: { bufferId: string }) => getCachedAudioBufferMock(input),
}));

const loggerWarnMock = vi.fn<(message: string) => void>();
vi.mock('#/infra/logger/appLogger', () => ({
    logger: {
        warn: (message: string) => loggerWarnMock(message),
        info: vi.fn(),
        error: vi.fn(),
    },
}));

// Count BasicPitch constructions so we can prove concurrent callers share a
// single model load instead of each building their own (the OOM/duplicate-
// load hazard the in-flight-promise memoization guards against).
const basicPitchCtor = vi.fn<(model: string | Promise<unknown>) => void>();
const basicPitchState = vi.hoisted(() => ({ model: Promise.resolve({}) as Promise<object> }));
vi.mock('@spotify/basic-pitch', () => ({
    BasicPitch: class {
        model = basicPitchState.model;
        constructor(model: string | Promise<unknown>) {
            basicPitchCtor(model);
        }
        evaluateModel(
            buffer: unknown,
            onComplete: (f: number[][], o: number[][], c: number[][]) => void,
            _onProgress: (p: number) => void
        ): Promise<void> {
            modelCalls.inputs.push(buffer);
            return evaluate().then(() => {
                for (const chunk of evaluationChunks.value) {
                    onComplete(chunk.frames, chunk.onsets, chunk.contours);
                }
            });
        }
    },
    outputToNotesPoly: vi.fn(() => []),
    addPitchBendsToNoteEvents: vi.fn((_c: unknown, notes: unknown) => notes),
    noteFramesToTime: vi.fn(() => []),
}));

vi.mock('virtual:sourdaw-basic-pitch-model', () => ({ modelUrl: 'mock-model-url' }));

const SAMPLE_RATE = 22_050;

function makeBuffer(durationSeconds: number, fill: (index: number) => number = () => 0): AudioBuffer {
    const data = new Float32Array(Math.round(durationSeconds * SAMPLE_RATE));
    for (let index = 0; index < data.length; index++) {
        data[index] = fill(index);
    }
    return {
        sampleRate: SAMPLE_RATE,
        length: data.length,
        numberOfChannels: 1,
        duration: data.length / SAMPLE_RATE,
        getChannelData: () => data,
    } as unknown as AudioBuffer;
}

function evaluatedSamples(input: unknown): Float32Array {
    if (input instanceof Float32Array) {
        return input;
    }
    return (input as AudioBuffer).getChannelData(0);
}

function stubResamplingContext(): {
    contexts: Array<[number, number, number]>;
    starts: Array<{ when: number; offset: number; duration: number | undefined }>;
} {
    const contexts: Array<[number, number, number]> = [];
    const starts: Array<{ when: number; offset: number; duration: number | undefined }> = [];
    let rendered: AudioBuffer | null = null;
    class ResamplingContext {
        destination = {};
        private readonly frames: number;
        private readonly rate: number;
        constructor(channels: number, frames: number, rate: number) {
            contexts.push([channels, frames, rate]);
            this.frames = frames;
            this.rate = rate;
        }
        createBufferSource() {
            const source = {
                buffer: null as AudioBuffer | null,
                connect: vi.fn(),
                disconnect: vi.fn(),
                start: vi.fn((when = 0, offset = 0, duration?: number) => {
                    starts.push({ when, offset, duration });
                    const buffer = source.buffer;
                    if (!buffer) {
                        throw new Error('No buffer was attached to the source');
                    }
                    const channel = buffer.getChannelData(0);
                    const out = new Float32Array(this.frames);
                    const step = buffer.sampleRate / this.rate;
                    const startSample = offset * buffer.sampleRate;
                    const count =
                        duration === undefined ? this.frames : Math.min(this.frames, Math.round(duration * this.rate));
                    for (let index = 0; index < count; index++) {
                        const position = startSample + index * step;
                        const base = Math.floor(position);
                        const fraction = position - base;
                        const low = channel[base] ?? 0;
                        const high = channel[base + 1] ?? low;
                        out[index] = low + (high - low) * fraction;
                    }
                    rendered = {
                        sampleRate: this.rate,
                        length: this.frames,
                        numberOfChannels: 1,
                        duration: this.frames / this.rate,
                        getChannelData: () => out,
                    } as unknown as AudioBuffer;
                }),
            };
            return source;
        }
        startRendering(): Promise<AudioBuffer> {
            if (!rendered) {
                throw new Error('start() was not called');
            }
            return Promise.resolve(rendered);
        }
    }
    vi.stubGlobal('OfflineAudioContext', ResamplingContext);
    return { contexts, starts };
}

describe('polyphonicAudioToMidi', () => {
    beforeEach(() => {
        getAllTracksMock.mockReset();
        getAllTracksMock.mockReturnValue([]);
        getCachedAudioBufferMock.mockReset();
        loggerWarnMock.mockReset();
        basicPitchCtor.mockReset();
        basicPitchState.model = Promise.resolve({});
        releaseGate.basicPitch = true;
        sourceAuthority.revision = 'source-revision';
        evaluate.mockReset().mockResolvedValue(undefined);
        evaluationChunks.value = [];
        modelCalls.inputs.length = 0;
        vi.mocked(outputToNotesPoly).mockClear();
        vi.mocked(addPitchBendsToNoteEvents).mockClear();
        vi.mocked(noteFramesToTime).mockReturnValue([]);
    });

    afterEach(() => vi.unstubAllGlobals());

    it('rejects conversion while Basic Pitch artifacts are withheld', async () => {
        releaseGate.basicPitch = false;

        await expect(polyphonicAudioToMidi({ clipId: 'clip-1' })).rejects.toThrow(/not admitted in this release/);
        expect(getAllTracksMock).not.toHaveBeenCalled();
    });

    it('should return null and warn when clip is not found', async () => {
        const result = await polyphonicAudioToMidi({ clipId: 'missing-clip' });

        expect(result).toBeNull();
        expect(loggerWarnMock).toHaveBeenCalledWith(expect.stringContaining('Clip not found'));
    });

    it('should return null and warn when audio buffer is not found', async () => {
        const clip = {
            id: 'clip-1',
            audioBufferId: 'buf-1',
            name: 'Take 1',
            startBeat: 0,
            endBeat: 4,
        };
        getAllTracksMock.mockReturnValue([{ clips: [clip] }]);
        getCachedAudioBufferMock.mockReturnValue(null);

        const result = await polyphonicAudioToMidi({ clipId: 'clip-1' });

        expect(result).toBeNull();
        expect(getCachedAudioBufferMock).toHaveBeenCalledWith({ bufferId: 'buf-1' });
        expect(loggerWarnMock).toHaveBeenCalledWith(expect.stringContaining('Audio buffer not found: buf-1'));
        expect(basicPitchCtor).not.toHaveBeenCalled();
    });

    it('should construct the Basic Pitch model only once across concurrent first calls', async () => {
        const clip = {
            id: 'clip-1',
            audioBufferId: 'buf-1',
            name: 'Take 1',
            startBeat: 0,
            endBeat: 4,
        };
        getAllTracksMock.mockReturnValue([{ clips: [clip] }]);
        getCachedAudioBufferMock.mockReturnValue(makeBuffer(1));

        // Two callers race before either finishes loading the model. The
        // memoized load promise must coalesce them onto a single BasicPitch.
        const model = Promise.withResolvers<object>();
        basicPitchState.model = model.promise;
        const conversions = Promise.all([
            polyphonicAudioToMidi({ clipId: 'clip-1' }),
            polyphonicAudioToMidi({ clipId: 'clip-1' }),
        ]);
        await vi.waitFor(() => expect(basicPitchCtor).toHaveBeenCalledTimes(1));
        expect(evaluate).not.toHaveBeenCalled();
        model.resolve({});
        await conversions;

        expect(getCachedAudioBufferMock).toHaveBeenCalledWith({ bufferId: 'buf-1' });
        expect(basicPitchCtor).toHaveBeenCalledTimes(1);
    });

    it('releases a rejected resample and retries in a fresh mono context', async () => {
        vi.resetModules();
        const { polyphonicAudioToMidi: convert } = await import('../polyphonicAudioToMidi');
        getAllTracksMock.mockReturnValue([
            { clips: [{ id: 'clip-1', audioBufferId: 'buf-1', name: 'Take', startBeat: 0, endBeat: 4 }] },
        ]);
        const input = { sampleRate: 48_000, length: 5, duration: 5 / 48_000 } as AudioBuffer;
        getCachedAudioBufferMock.mockReturnValue(input);
        const sources: Array<{
            buffer: AudioBuffer | null;
            connect: ReturnType<typeof vi.fn>;
            start: ReturnType<typeof vi.fn>;
            disconnect: ReturnType<typeof vi.fn>;
        }> = [];
        const contexts: Array<[number, number, number]> = [];
        vi.stubGlobal(
            'OfflineAudioContext',
            class {
                destination = {};
                constructor(channels: number, frames: number, rate: number) {
                    contexts.push([channels, frames, rate]);
                }
                createBufferSource() {
                    const source = {
                        buffer: null as AudioBuffer | null,
                        connect: vi.fn(),
                        start: vi.fn(),
                        disconnect: vi.fn(),
                    };
                    sources.push(source);
                    return source;
                }
                startRendering() {
                    if (contexts.length === 1) {
                        return Promise.reject(new Error('resample failed'));
                    }
                    return Promise.resolve({ sampleRate: 22_050, length: 3, duration: 3 / 22_050 } as AudioBuffer);
                }
            }
        );
        await expect(convert({ clipId: 'clip-1' })).rejects.toThrow('resample failed');
        expect(evaluate).not.toHaveBeenCalled();
        expect(sources[0]!.disconnect).toHaveBeenCalledOnce();
        await convert({ clipId: 'clip-1' });
        expect(contexts).toEqual([
            [1, 3, 22_050],
            [1, 3, 22_050],
        ]);
        expect(sources[1]!.buffer).toBe(input);
        expect(sources[1]!.start).toHaveBeenCalledOnce();
        expect(sources[1]!.disconnect).toHaveBeenCalledOnce();
        expect(evaluate).toHaveBeenCalledOnce();
    });

    it.each(['changed-source', 'cancelled', 'unchanged'] as const)(
        'retains its original owner through %s inference',
        async (transition) => {
            getAllTracksMock.mockReturnValue([
                { clips: [{ id: 'clip-1', audioBufferId: 'buf-1', name: 'Take', startBeat: 0, endBeat: 4 }] },
            ]);
            getCachedAudioBufferMock.mockReturnValue(makeBuffer(1));
            const notes = [{ pitchMidi: 60, startTimeSeconds: 0.2, durationSeconds: 0.3, amplitude: 0.8 }];
            vi.mocked(noteFramesToTime).mockReturnValue(notes);
            let enter!: () => void;
            let release!: () => void;
            const entered = new Promise<void>((resolve) => {
                enter = resolve;
            });
            const pending = new Promise<void>((resolve) => {
                release = resolve;
            });
            evaluate.mockImplementationOnce(() => {
                enter();
                return pending;
            });
            const controller = new AbortController();
            const analysis = polyphonicAudioToMidi({ clipId: 'clip-1', signal: controller.signal });
            await entered;
            if (transition === 'changed-source') {
                sourceAuthority.revision = 'replacement-revision';
            }
            if (transition === 'cancelled') {
                controller.abort();
            }
            release();
            const result = await analysis;
            if (transition !== 'unchanged') {
                expect(result).toBeNull();
            } else {
                expect(result).toEqual({
                    notes,
                    sourceClip: {
                        startBeat: 0,
                        endBeat: 4,
                        name: 'Take',
                        projectRevision: 'source-revision',
                        signal: controller.signal,
                    },
                });
            }
        }
    );

    it('retains each ordered callback chunk exactly once in all three model output streams', async () => {
        getAllTracksMock.mockReturnValue([
            { clips: [{ id: 'clip-1', audioBufferId: 'buf-1', name: 'Take', startBeat: 0, endBeat: 8 }] },
        ]);
        getCachedAudioBufferMock.mockReturnValue(makeBuffer(4));
        evaluationChunks.value = [
            { frames: [[7], [2]], onsets: [[17], [12]], contours: [[27], [22]] },
            { frames: [[5]], onsets: [[15]], contours: [[25]] },
            { frames: [[9], [1], [6]], onsets: [[19], [11], [16]], contours: [[29], [21], [26]] },
        ];

        await polyphonicAudioToMidi({ clipId: 'clip-1' });

        expect(outputToNotesPoly).toHaveBeenCalledExactlyOnceWith(
            [[7], [2], [5], [9], [1], [6]],
            [[17], [12], [15], [19], [11], [16]],
            0.5,
            0.3,
            11,
            true,
            null,
            null,
            true,
            5
        );
        expect(addPitchBendsToNoteEvents).toHaveBeenCalledExactlyOnceWith([[27], [22], [25], [29], [21], [26]], []);
    });

    it('sends only the audible source window for a source-offset clip', async () => {
        const source = makeBuffer(8, (index) => {
            const seconds = index / SAMPLE_RATE;
            if (seconds >= 1 && seconds < 2) {
                return 0.25;
            }
            if (seconds >= 6 && seconds < 7) {
                return 0.75;
            }
            return 0;
        });
        getAllTracksMock.mockReturnValue([
            {
                clips: [
                    {
                        id: 'clip-1',
                        audioBufferId: 'buf-1',
                        name: 'Take',
                        startBeat: 0,
                        endBeat: 4,
                        audioOffsetSeconds: 5,
                    },
                ],
            },
        ]);
        getCachedAudioBufferMock.mockReturnValue(source);

        await polyphonicAudioToMidi({ clipId: 'clip-1' });

        expect(modelCalls.inputs).toHaveLength(1);
        const samples = evaluatedSamples(modelCalls.inputs[0]);
        expect(samples).toHaveLength(2 * SAMPLE_RATE);
        expect(samples[Math.floor(0.5 * SAMPLE_RATE)]).toBe(0);
        expect(samples[Math.floor(1.5 * SAMPLE_RATE)]).toBe(0.75);
        expect(samples.includes(0.25)).toBe(false);
    });

    it('trims the model input to the clip duration', async () => {
        const source = makeBuffer(5, (index) => {
            const seconds = index / SAMPLE_RATE;
            if (seconds >= 0.5 && seconds < 1) {
                return 0.25;
            }
            if (seconds >= 3 && seconds < 4) {
                return 0.75;
            }
            return 0;
        });
        getAllTracksMock.mockReturnValue([
            { clips: [{ id: 'clip-1', audioBufferId: 'buf-1', name: 'Take', startBeat: 0, endBeat: 4 }] },
        ]);
        getCachedAudioBufferMock.mockReturnValue(source);

        await polyphonicAudioToMidi({ clipId: 'clip-1' });

        expect(modelCalls.inputs).toHaveLength(1);
        const samples = evaluatedSamples(modelCalls.inputs[0]);
        expect(samples).toHaveLength(2 * SAMPLE_RATE);
        expect(samples.includes(0.25)).toBe(true);
        expect(samples.includes(0.75)).toBe(false);
    });

    it('scales the evaluated source window and note times by the stretch ratio', async () => {
        const source = makeBuffer(10, (index) => (index >= 5 * SAMPLE_RATE ? 0.5 : 0));
        getAllTracksMock.mockReturnValue([
            {
                clips: [
                    {
                        id: 'clip-1',
                        audioBufferId: 'buf-1',
                        name: 'Take',
                        startBeat: 0,
                        endBeat: 4,
                        audioOffsetSeconds: 5,
                        stretchMode: 'repitch',
                        stretchRatio: 2,
                    },
                ],
            },
        ]);
        getCachedAudioBufferMock.mockReturnValue(source);
        vi.mocked(noteFramesToTime).mockReturnValueOnce([
            { pitchMidi: 60, startTimeSeconds: 1, durationSeconds: 0.5, amplitude: 0.8 },
        ]);

        const result = await polyphonicAudioToMidi({ clipId: 'clip-1' });

        expect(modelCalls.inputs).toHaveLength(1);
        const samples = evaluatedSamples(modelCalls.inputs[0]);
        expect(samples).toHaveLength(4 * SAMPLE_RATE);
        expect(samples[0]).toBe(0.5);
        expect(samples[samples.length - 1]).toBe(0.5);
        expect(result?.notes).toEqual([
            { pitchMidi: 60, startTimeSeconds: 0.5, durationSeconds: 0.25, amplitude: 0.8 },
        ]);
    });

    it('evaluates each audible loop pass and places its notes on the pass timeline', async () => {
        const source = makeBuffer(4, (index) => {
            const seconds = index / SAMPLE_RATE;
            if (seconds < 1) {
                return 0.25;
            }
            if (seconds < 2) {
                return 0.75;
            }
            if (seconds < 3) {
                return 0.125;
            }
            return 0.875;
        });
        getAllTracksMock.mockReturnValue([
            {
                clips: [
                    {
                        id: 'clip-1',
                        audioBufferId: 'buf-1',
                        name: 'Take',
                        startBeat: 0,
                        endBeat: 8,
                        loopEnabled: true,
                        loopLength: 4,
                        audioOffsetSeconds: 0,
                    },
                ],
            },
        ]);
        getCachedAudioBufferMock.mockReturnValue(source);
        vi.mocked(noteFramesToTime)
            .mockReturnValueOnce([{ pitchMidi: 60, startTimeSeconds: 0.5, durationSeconds: 0.5, amplitude: 0.8 }])
            .mockReturnValueOnce([{ pitchMidi: 64, startTimeSeconds: 0.5, durationSeconds: 0.5, amplitude: 0.8 }]);

        const result = await polyphonicAudioToMidi({ clipId: 'clip-1' });

        expect(modelCalls.inputs).toHaveLength(2);
        for (const input of modelCalls.inputs) {
            const samples = evaluatedSamples(input);
            expect(samples).toHaveLength(2 * SAMPLE_RATE);
            expect(samples[0]).toBe(0.25);
            expect(samples[Math.floor(1.5 * SAMPLE_RATE)]).toBe(0.75);
            expect(samples.includes(0.125)).toBe(false);
            expect(samples.includes(0.875)).toBe(false);
        }
        expect(result?.notes.map((note) => note.startTimeSeconds)).toEqual([0.5, 2.5]);
    });

    it('resamples only the offset stretched window at 48 kHz', async () => {
        const sampleRate = 48_000;
        const data = new Float32Array(sampleRate * 10);
        for (let index = 0; index < data.length; index++) {
            const seconds = index / sampleRate;
            if (seconds >= 1 && seconds < 2) {
                data[index] = 0.25;
            } else if (seconds >= 6 && seconds < 8) {
                data[index] = 0.75;
            }
        }
        const source = {
            sampleRate,
            length: data.length,
            numberOfChannels: 1,
            duration: data.length / sampleRate,
            getChannelData: () => data,
        } as unknown as AudioBuffer;
        getAllTracksMock.mockReturnValue([
            {
                clips: [
                    {
                        id: 'clip-1',
                        audioBufferId: 'buf-1',
                        name: 'Take',
                        startBeat: 0,
                        endBeat: 4,
                        audioOffsetSeconds: 5,
                        stretchMode: 'repitch',
                        stretchRatio: 2,
                    },
                ],
            },
        ]);
        getCachedAudioBufferMock.mockReturnValue(source);
        const { contexts, starts } = stubResamplingContext();

        await polyphonicAudioToMidi({ clipId: 'clip-1' });

        expect(contexts).toEqual([[1, 4 * SAMPLE_RATE, SAMPLE_RATE]]);
        expect(starts).toEqual([{ when: 0, offset: 5, duration: 4 }]);
        expect(modelCalls.inputs).toHaveLength(1);
        const samples = evaluatedSamples(modelCalls.inputs[0]);
        expect(samples).toHaveLength(4 * SAMPLE_RATE);
        expect(samples[0]).toBe(0);
        expect(samples[Math.round(1.5 * SAMPLE_RATE)]).toBeCloseTo(0.75, 4);
        expect(samples[Math.round(2.5 * SAMPLE_RATE)]).toBeCloseTo(0.75, 4);
        expect(samples[Math.round(3.5 * SAMPLE_RATE)]).toBe(0);
        expect(samples.includes(0.25)).toBe(false);
    });

    it('evaluates and maps a half-speed stretch window', async () => {
        const source = makeBuffer(4, (index) => {
            const seconds = index / SAMPLE_RATE;
            if (seconds >= 0.5 && seconds < 1) {
                return 0.25;
            }
            if (seconds >= 1 && seconds < 2) {
                return 0.75;
            }
            return 0;
        });
        getAllTracksMock.mockReturnValue([
            {
                clips: [
                    {
                        id: 'clip-1',
                        audioBufferId: 'buf-1',
                        name: 'Take',
                        startBeat: 0,
                        endBeat: 4,
                        audioOffsetSeconds: 1,
                        stretchMode: 'repitch',
                        stretchRatio: 0.5,
                    },
                ],
            },
        ]);
        getCachedAudioBufferMock.mockReturnValue(source);
        vi.mocked(noteFramesToTime).mockReturnValueOnce([
            { pitchMidi: 60, startTimeSeconds: 0.5, durationSeconds: 0.2, amplitude: 0.8 },
        ]);

        const result = await polyphonicAudioToMidi({ clipId: 'clip-1' });

        expect(modelCalls.inputs).toHaveLength(1);
        const samples = evaluatedSamples(modelCalls.inputs[0]);
        expect(samples).toHaveLength(SAMPLE_RATE);
        expect(samples[0]).toBe(0.75);
        expect(samples.includes(0.25)).toBe(false);
        expect(result?.notes).toEqual([
            {
                pitchMidi: 60,
                startTimeSeconds: 1,
                durationSeconds: expect.closeTo(0.4, 12),
                amplitude: 0.8,
            },
        ]);
    });

    it('evaluates a trimmed, offset loop pass window at its source entry', async () => {
        const source = makeBuffer(5, (index) => index / SAMPLE_RATE);
        getAllTracksMock.mockReturnValue([
            {
                clips: [
                    {
                        id: 'clip-1',
                        audioBufferId: 'buf-1',
                        name: 'Take',
                        startBeat: 4,
                        endBeat: 12,
                        loopEnabled: true,
                        loopLength: 4,
                        audioOffsetSeconds: 1,
                    },
                ],
            },
        ]);
        getCachedAudioBufferMock.mockReturnValue(source);
        vi.mocked(noteFramesToTime)
            .mockReturnValueOnce([{ pitchMidi: 60, startTimeSeconds: 0.5, durationSeconds: 0.2, amplitude: 0.8 }])
            .mockReturnValueOnce([{ pitchMidi: 64, startTimeSeconds: 0.5, durationSeconds: 0.2, amplitude: 0.8 }]);

        const result = await polyphonicAudioToMidi({ clipId: 'clip-1' });

        expect(modelCalls.inputs).toHaveLength(2);
        for (const input of modelCalls.inputs) {
            const samples = evaluatedSamples(input);
            expect(samples).toHaveLength(2 * SAMPLE_RATE);
            expect(samples[0]).toBeCloseTo(1, 5);
            expect(samples[samples.length - 1]).toBeCloseTo(3, 2);
        }
        expect(result?.notes.map((note) => [note.pitchMidi, note.startTimeSeconds])).toEqual([
            [60, 0.5],
            [64, 2.5],
        ]);
    });

    it('clamps each resampled loop window to the remaining source buffer', async () => {
        const sampleRate = 48_000;
        const data = new Float32Array(sampleRate * 3);
        for (let index = 0; index < data.length; index++) {
            data[index] = index / sampleRate;
        }
        const source = {
            sampleRate,
            length: data.length,
            numberOfChannels: 1,
            duration: data.length / sampleRate,
            getChannelData: () => data,
        } as unknown as AudioBuffer;
        getAllTracksMock.mockReturnValue([
            {
                clips: [
                    {
                        id: 'clip-1',
                        audioBufferId: 'buf-1',
                        name: 'Take',
                        startBeat: 0,
                        endBeat: 8,
                        loopEnabled: true,
                        loopLength: 4,
                        audioOffsetSeconds: 2,
                    },
                ],
            },
        ]);
        getCachedAudioBufferMock.mockReturnValue(source);
        const { contexts, starts } = stubResamplingContext();
        vi.mocked(noteFramesToTime)
            .mockReturnValueOnce([{ pitchMidi: 60, startTimeSeconds: 0.25, durationSeconds: 0.1, amplitude: 0.8 }])
            .mockReturnValueOnce([{ pitchMidi: 64, startTimeSeconds: 0.25, durationSeconds: 0.1, amplitude: 0.8 }]);

        const result = await polyphonicAudioToMidi({ clipId: 'clip-1' });

        expect(contexts).toEqual([
            [1, SAMPLE_RATE, SAMPLE_RATE],
            [1, SAMPLE_RATE, SAMPLE_RATE],
        ]);
        expect(starts).toEqual([
            { when: 0, offset: 2, duration: 1 },
            { when: 0, offset: 2, duration: 1 },
        ]);
        expect(modelCalls.inputs).toHaveLength(2);
        for (const input of modelCalls.inputs) {
            const samples = evaluatedSamples(input);
            expect(samples).toHaveLength(SAMPLE_RATE);
            expect(samples[0]).toBeCloseTo(2, 5);
            expect(samples[samples.length - 1]).toBeCloseTo(3, 2);
        }
        expect(result?.notes.map((note) => note.startTimeSeconds)).toEqual([0.25, 2.25]);
    });

    it('returns null without evaluating the model when no source is audible', async () => {
        const source = makeBuffer(1, () => 0.4);
        getAllTracksMock.mockReturnValue([
            {
                clips: [
                    {
                        id: 'clip-1',
                        audioBufferId: 'buf-1',
                        name: 'Take',
                        startBeat: 0,
                        endBeat: 4,
                        audioOffsetSeconds: 3,
                    },
                ],
            },
        ]);
        getCachedAudioBufferMock.mockReturnValue(source);

        const result = await polyphonicAudioToMidi({ clipId: 'clip-1' });

        expect(result).toBeNull();
        expect(modelCalls.inputs).toHaveLength(0);
        expect(evaluate).not.toHaveBeenCalled();
        expect(loggerWarnMock).toHaveBeenCalledWith(expect.stringContaining('No audible source window'));
    });

    it('places notes after signed source pre-roll', async () => {
        const source = makeBuffer(1, () => 0.4);
        getAllTracksMock.mockReturnValue([
            {
                clips: [
                    {
                        id: 'clip-1',
                        audioBufferId: 'buf-1',
                        name: 'Take',
                        startBeat: 0,
                        endBeat: 2,
                        audioOffsetSeconds: -0.5,
                    },
                ],
            },
        ]);
        getCachedAudioBufferMock.mockReturnValue(source);
        vi.mocked(noteFramesToTime).mockReturnValueOnce([
            { pitchMidi: 60, startTimeSeconds: 0.25, durationSeconds: 0.1, amplitude: 0.8 },
        ]);

        const result = await polyphonicAudioToMidi({ clipId: 'clip-1' });

        expect(modelCalls.inputs).toHaveLength(1);
        expect(evaluatedSamples(modelCalls.inputs[0])).toHaveLength(0.5 * SAMPLE_RATE);
        expect(result?.notes).toEqual([
            {
                pitchMidi: 60,
                startTimeSeconds: 0.75,
                durationSeconds: expect.closeTo(0.1, 12),
                amplitude: 0.8,
            },
        ]);
    });
});
