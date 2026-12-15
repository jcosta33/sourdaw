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
            _buffer: unknown,
            onComplete: (f: number[][], o: number[][], c: number[][]) => void,
            _onProgress: (p: number) => void
        ): Promise<void> {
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
        getCachedAudioBufferMock.mockReturnValue({
            sampleRate: 22050,
            length: 22050,
            duration: 1,
            numberOfChannels: 1,
        } as unknown as AudioBuffer);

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
            getCachedAudioBufferMock.mockReturnValue({
                sampleRate: 22050,
                length: 22050,
                duration: 1,
                numberOfChannels: 1,
            } as AudioBuffer);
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
        getCachedAudioBufferMock.mockReturnValue({ sampleRate: 22050, duration: 4 } as AudioBuffer);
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
});
