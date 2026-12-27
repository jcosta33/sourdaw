import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { undoHistoryStore } from '#/modules/Command/stores';
import { arrangementStore, defaultArrangementId } from '#/modules/Project/stores';
import { projectAudioLoopPassSegments } from '#/utils/audioSourceTime';

import { reverseClip } from '../reverseClip';
import { reversedClipAudioSource } from '../reversedClipAudioSource';

const mocks = vi.hoisted(() => ({
    getTrackState: vi.fn(),
    notifyUser: vi.fn(),
    updateClip: vi.fn(),
    getCachedAudioBuffer: vi.fn(),
    cacheAudioBuffer: vi.fn(),
    clearClipPitchAnalysis: vi.fn(),
    resolveEligibleClipWriteTarget: vi.fn(),
    transportTempo: 60,
    tempoMapChanges: [] as { beat: number; tempo: number; curve: 'instant' }[],
    readTempoAtBeat: vi.fn(
        ({
            changes,
            defaultTempo,
        }: {
            changes: readonly { beat: number; tempo: number }[];
            beat: number;
            defaultTempo: number;
        }) => {
            if (changes.length === 0) {
                return defaultTempo;
            }
            let governing = changes[0]!.tempo;
            for (const change of changes) {
                if (change.beat <= 0) {
                    governing = change.tempo;
                }
            }
            return governing;
        }
    ),
}));

vi.mock('#/modules/Arrangement/repositories/track/getTrackState', () => ({
    getTrackState: mocks.getTrackState,
}));

vi.mock('#/modules/Arrangement/repositories/track/updateClip', () => ({
    updateClip: mocks.updateClip,
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getCachedAudioBuffer: mocks.getCachedAudioBuffer,
    cacheAudioBuffer: mocks.cacheAudioBuffer,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

vi.mock('#/modules/Knead/useCases', () => ({
    clearClipPitchAnalysis: mocks.clearClipPitchAnalysis,
}));

vi.mock('../../../stores/resolveEligibleClipWriteTarget', () => ({
    resolveEligibleClipWriteTarget: mocks.resolveEligibleClipWriteTarget,
}));

vi.mock('#/modules/Transport/stores', () => ({
    transportStore: {
        get value() {
            return { tempo: mocks.transportTempo };
        },
    },
    tempoMapStore: {
        get value() {
            return { changes: mocks.tempoMapChanges };
        },
    },
    readTempoAtBeat: ({ beat }: { beat: number }) =>
        mocks.readTempoAtBeat({
            changes: mocks.tempoMapChanges,
            beat,
            defaultTempo: mocks.transportTempo,
        }),
    readSecondsAtBeat: ({ beat }: { beat: number }) => integratedSecondsAtBeat(beat),
    readBeatAtSamples: () => {
        throw new Error('reverse never maps source seconds back to beats');
    },
}));

/** Song seconds at a beat through the mocked instant-step tempo map. */
function integratedSecondsAtBeat(beat: number): number {
    const steps = [...mocks.tempoMapChanges].sort((left, right) => left.beat - right.beat);
    let seconds = 0;
    let cursor = 0;
    let tempo = mocks.transportTempo;
    for (const step of steps) {
        if (step.beat >= beat) {
            break;
        }
        seconds += ((Math.max(cursor, step.beat) - cursor) * 60) / tempo;
        cursor = Math.max(cursor, step.beat);
        tempo = step.tempo;
    }
    return seconds + ((beat - cursor) * 60) / tempo;
}

type CanonicalClip = {
    id: string;
    type: 'audio';
    audioBufferId: string;
    name: string;
    startBeat: number;
    endBeat: number;
    fadeInBeats: number;
    fadeOutBeats: number;
    audioOffsetBeats?: number;
    audioOffsetSeconds?: number;
    audioUnwrappedOffsetSeconds?: number;
    audioLoopStartSeconds?: number;
    audioLoopPassEntrySeconds?: number;
    audioLoopPassOriginBeat?: number;
    stretchMode?: 'off' | 'repitch' | 'timestretch';
    stretchRatio?: number;
    loopEnabled?: boolean;
    loopLength?: number;
    loopOriginBeat?: number;
};

/** The first source second the live and offline readers play for a clip. */
function readerEntrySeconds(clip: CanonicalClip): number {
    const segment = projectAudioLoopPassSegments({
        clip,
        loopLengthBeats: clip.loopLength ?? clip.endBeat - clip.startBeat,
        iterationStartBeat: clip.startBeat,
        iterationEndBeat: clip.endBeat,
        stretchRatio: clip.stretchMode && clip.stretchMode !== 'off' ? (clip.stretchRatio ?? 1) : 1,
        tempoAtClipStart: mocks.readTempoAtBeat({
            changes: mocks.tempoMapChanges,
            beat: clip.startBeat,
            defaultTempo: mocks.transportTempo,
        }),
        secondsAtBeat: integratedSecondsAtBeat,
    })[0];
    if (!segment) {
        throw new Error('the readers project no segment for the clip');
    }
    return segment.sourceStartSeconds;
}

describe('reverseClip', () => {
    let mockCtx: any;

    function stubCachedAudioBuffer(
        bufferIds: readonly string[],
        data: Float32Array = new Float32Array(4),
        sampleRate = 44100
    ): void {
        mocks.getCachedAudioBuffer.mockImplementation(({ bufferId }: { bufferId: string }) => {
            if (bufferIds.includes(bufferId)) {
                return {
                    numberOfChannels: 1,
                    length: data.length,
                    sampleRate,
                    getChannelData: vi.fn(() => data),
                };
            }
            return null;
        });
    }

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.resolveEligibleClipWriteTarget.mockReturnValue({
            status: 'eligible',
            trackId: 'track-1',
            clipId: 'c1',
        });
        mocks.transportTempo = 60;
        mocks.tempoMapChanges = [];
        mocks.readTempoAtBeat.mockImplementation(
            ({
                changes,
                defaultTempo,
            }: {
                changes: readonly { beat: number; tempo: number }[];
                beat: number;
                defaultTempo: number;
            }) => {
                if (changes.length === 0) {
                    return defaultTempo;
                }
                let governing = changes[0]!.tempo;
                for (const change of changes) {
                    if (change.beat <= 0) {
                        governing = change.tempo;
                    }
                }
                return governing;
            }
        );
        mockCtx = {
            createBuffer: vi.fn(),
        };

        // Use regular function to satisfy 'constructor' check
        globalThis.OfflineAudioContext = function () {
            return mockCtx;
        } as any;
        vi.stubGlobal('AudioBuffer', function ({ numberOfChannels, length, sampleRate }: AudioBufferOptions) {
            return mockCtx.createBuffer(numberOfChannels, length, sampleRate);
        });
    });

    afterEach(() => {
        arrangementStore.set({
            arrangements: [
                {
                    id: defaultArrangementId,
                    name: 'Arrangement 1',
                    tracks: { tracks: [], selectedTrackId: null },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
            ],
            activeArrangementId: defaultArrangementId,
        });
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('does not publish when buffer allocation fails and retries without a render context', () => {
        const clip = { id: 'c1', type: 'audio', audioBufferId: 'buf1', name: 'Sample' };
        mocks.getTrackState.mockReturnValue({ tracks: [{ id: 'track-1', clips: [clip] }] });
        mocks.getCachedAudioBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: 2,
            sampleRate: 44100,
            getChannelData: () => new Float32Array([1, 2]),
        });
        mocks.updateClip.mockImplementation((_id: string, update: (candidate: typeof clip) => typeof clip) => {
            update(clip);
            return true;
        });
        const allocate = vi
            .fn()
            .mockImplementationOnce(() => {
                throw new Error('buffer allocation failed');
            })
            .mockReturnValue({ getChannelData: () => new Float32Array(2) });
        vi.stubGlobal('AudioBuffer', function (options: AudioBufferOptions) {
            return allocate(options);
        });
        const offline = vi.fn();
        vi.stubGlobal('OfflineAudioContext', offline);
        expect(() => reverseClip('c1')).toThrow('buffer allocation failed');
        expect(mocks.updateClip).not.toHaveBeenCalled();
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(reverseClip('c1')).toBe(true);
        expect(mocks.cacheAudioBuffer).toHaveBeenCalledOnce();
        expect(offline).not.toHaveBeenCalled();
    });

    it('reverses an audio clip buffer and updates its ID', () => {
        vi.spyOn(Date, 'now').mockReturnValue(12345);

        const mockClip = { id: 'c1', type: 'audio', audioBufferId: 'buf1', name: 'Sample' };
        const events: string[] = [];
        let publishedClip: typeof mockClip | undefined;
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [mockClip] }],
        });
        mocks.cacheAudioBuffer.mockImplementation(() => {
            events.push('cache');
        });
        mocks.updateClip.mockImplementation(
            (_clipId: string, updater: (candidate: typeof mockClip) => typeof mockClip) => {
                publishedClip = updater(mockClip);
                events.push('publish');
                return true;
            }
        );

        const originalData = new Float32Array(100);
        originalData[0] = 1.0;
        originalData[99] = 0.5;

        const reversedData = new Float32Array(100);

        mocks.getCachedAudioBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: 100,
            sampleRate: 44100,
            getChannelData: vi.fn(() => originalData),
        });

        const reversedBuffer = {
            numberOfChannels: 1,
            length: 100,
            getChannelData: vi.fn(() => reversedData),
        };
        mockCtx.createBuffer.mockReturnValue(reversedBuffer);

        const didWrite = reverseClip('c1');

        expect(didWrite).toBe(true);
        expect(mocks.getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'buf1' });
        expect(mocks.cacheAudioBuffer).toHaveBeenCalledWith({
            buffer: reversedBuffer,
            bufferId: 'reversed-buf1-12345',
        });
        expect(mocks.updateClip).toHaveBeenCalledWith('c1', expect.any(Function));
        expect(events).toEqual(['cache', 'publish']);
        expect(publishedClip?.audioBufferId).toBe('reversed-buf1-12345');
        expect(publishedClip?.name).toBe('Sample (reversed)');

        // Verify the math
        expect(reversedData[0]).toBe(0.5);
        expect(reversedData[99]).toBe(1.0);
    });

    it('mirrors the clip fades so the reversed audio keeps its drawn edges', () => {
        const mockClip = {
            id: 'c1',
            type: 'audio',
            audioBufferId: 'buf1',
            name: 'Sample',
            fadeInBeats: 0.5,
            fadeOutBeats: 2,
        };
        let publishedClip: typeof mockClip | undefined;
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [mockClip] }],
        });
        mocks.updateClip.mockImplementation(
            (_clipId: string, updater: (candidate: typeof mockClip) => typeof mockClip) => {
                publishedClip = updater(mockClip);
                return true;
            }
        );
        mocks.getCachedAudioBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: 4,
            sampleRate: 44100,
            getChannelData: vi.fn(() => new Float32Array(4)),
        });
        mockCtx.createBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: 4,
            getChannelData: vi.fn(() => new Float32Array(4)),
        });

        reverseClip('c1');

        // The fade-in at the original head now sits at the reversed tail, and the
        // fade-out at the original tail now opens the clip.
        expect(publishedClip?.fadeInBeats).toBe(2);
        expect(publishedClip?.fadeOutBeats).toBe(0.5);
    });

    it('keeps a zero audioOffsetBeats after reverse and still swaps fades', () => {
        // 4 beats of source at 60 BPM, 8 samples/beat — clip uses the whole buffer.
        const sampleRate = 8;
        const sourceSamples = 32;
        const originalData = new Float32Array(sourceSamples);
        const reversedData = new Float32Array(sourceSamples);
        const mockClip = {
            id: 'c1',
            type: 'audio',
            audioBufferId: 'buf1',
            name: 'Sample',
            startBeat: 0,
            endBeat: 4,
            audioOffsetBeats: 0,
            fadeInBeats: 0.5,
            fadeOutBeats: 2,
        };
        let publishedClip: typeof mockClip | undefined;
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [mockClip] }],
        });
        mocks.updateClip.mockImplementation(
            (_clipId: string, updater: (candidate: typeof mockClip) => typeof mockClip) => {
                publishedClip = updater(mockClip);
                return true;
            }
        );
        mocks.getCachedAudioBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            sampleRate,
            getChannelData: vi.fn(() => originalData),
        });
        mockCtx.createBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            getChannelData: vi.fn(() => reversedData),
        });

        reverseClip('c1');

        expect(publishedClip?.audioOffsetBeats).toBe(0);
        expect(publishedClip?.fadeInBeats).toBe(2);
        expect(publishedClip?.fadeOutBeats).toBe(0.5);
    });

    it('refuses the advanced beat-only window whose wrap is not a linear source passage', () => {
        // An 8-beat buffer at 60 BPM (sampleRate 8), looped clip L=4 trimmed by
        // one beat: start 1, offset 1, anchor 0. Carrying the anchor would mix
        // the old basis's advance into the new one (region [2,6) over the
        // mirrored window [3,7)).
        const sampleRate = 8;
        const sourceSamples = 64;
        const mockClip = {
            id: 'c1',
            type: 'audio',
            audioBufferId: 'buf1',
            name: 'Sample',
            startBeat: 1,
            endBeat: 5,
            audioOffsetBeats: 1,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
        };
        let publishedClip: typeof mockClip | undefined;
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [mockClip] }],
        });
        mocks.updateClip.mockImplementation(
            (_clipId: string, updater: (candidate: typeof mockClip) => typeof mockClip) => {
                publishedClip = updater(mockClip);
                return true;
            }
        );
        mocks.getCachedAudioBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            sampleRate,
            getChannelData: vi.fn(() => new Float32Array(sourceSamples)),
        });
        mockCtx.createBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            getChannelData: vi.fn(() => new Float32Array(sourceSamples)),
        });

        reverseClip('c1');

        const segments = projectAudioLoopPassSegments({
            clip: mockClip,
            loopLengthBeats: 4,
            iterationStartBeat: 1,
            iterationEndBeat: 5,
            stretchRatio: 1,
            tempoAtClipStart: 60,
            secondsAtBeat: (beat) => beat,
        });
        expect(segments.map((segment) => segment.sourceStartSeconds)).toEqual([1, 0]);
        // The last visible source frame is 7; the old linear exit read 39.
        expect((segments.at(-1)!.sourceStartSeconds + 1) * sampleRate - 1).toBe(7);
        expect((1 + 4) * sampleRate - 1).toBe(39);
        expect(publishedClip).toBeUndefined();
        expect(mockCtx.createBuffer).not.toHaveBeenCalled();
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.clearClipPitchAnalysis).not.toHaveBeenCalled();
    });

    it('restamps an untrimmed anchored clip to its unchanged start, advance zero before and after', () => {
        // Untrimmed, the anchor derives advance zero before and after — the
        // pre/post agreement the anchor law promises. The clip spans [0,4)
        // with L=4: the mirrored window head is S − 0 − 4 = 4, and the
        // restamped anchor is the clip's own start, 0.
        const sampleRate = 8;
        const sourceSamples = 64;
        const mockClip = {
            id: 'c1',
            type: 'audio',
            audioBufferId: 'buf1',
            name: 'Sample',
            startBeat: 0,
            endBeat: 4,
            audioOffsetBeats: 0,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
        };
        let publishedClip: typeof mockClip | undefined;
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [mockClip] }],
        });
        mocks.updateClip.mockImplementation(
            (_clipId: string, updater: (candidate: typeof mockClip) => typeof mockClip) => {
                publishedClip = updater(mockClip);
                return true;
            }
        );
        mocks.getCachedAudioBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            sampleRate,
            getChannelData: vi.fn(() => new Float32Array(sourceSamples)),
        });
        mockCtx.createBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            getChannelData: vi.fn(() => new Float32Array(sourceSamples)),
        });

        reverseClip('c1');

        expect(publishedClip?.audioOffsetBeats).toBe(4);
        expect(publishedClip?.loopOriginBeat).toBe(0);
    });

    it('keeps the loop anchor key absent when reversing an unanchored source', () => {
        const sampleRate = 8;
        const sourceSamples = 64;
        const mockClip = {
            id: 'c1',
            type: 'audio',
            audioBufferId: 'buf1',
            name: 'Sample',
            startBeat: 1,
            endBeat: 5,
            audioOffsetBeats: 1,
            loopEnabled: true,
            loopLength: 4,
        };
        let publishedClip: typeof mockClip | undefined;
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [mockClip] }],
        });
        mocks.updateClip.mockImplementation(
            (_clipId: string, updater: (candidate: typeof mockClip) => typeof mockClip) => {
                publishedClip = updater(mockClip);
                return true;
            }
        );
        mocks.getCachedAudioBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            sampleRate,
            getChannelData: vi.fn(() => new Float32Array(sourceSamples)),
        });
        mockCtx.createBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            getChannelData: vi.fn(() => new Float32Array(sourceSamples)),
        });

        reverseClip('c1');

        expect(publishedClip).toBeDefined();
        expect('loopOriginBeat' in publishedClip!).toBe(false);
    });

    it('remaps audioOffsetBeats so the reversed playback window is the original clip window backwards', () => {
        // 60 BPM → 1 s/beat. sampleRate 8 → 8 samples/beat. 32-sample buffer = 4 beats.
        const sampleRate = 8;
        const sourceSamples = 32;
        const originalData = new Float32Array(sourceSamples);
        for (let index = 0; index < sourceSamples; index++) {
            originalData[index] = index;
        }
        const reversedData = new Float32Array(sourceSamples);
        const mockClip = {
            id: 'c1',
            type: 'audio',
            audioBufferId: 'buf1',
            name: 'Sample',
            startBeat: 0,
            endBeat: 1,
            audioOffsetBeats: 1,
        };
        let publishedClip: typeof mockClip | undefined;
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [mockClip] }],
        });
        mocks.updateClip.mockImplementation(
            (_clipId: string, updater: (candidate: typeof mockClip) => typeof mockClip) => {
                publishedClip = updater(mockClip);
                return true;
            }
        );
        mocks.getCachedAudioBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            sampleRate,
            getChannelData: vi.fn(() => originalData),
        });
        mockCtx.createBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            getChannelData: vi.fn(() => reversedData),
        });

        reverseClip('c1');

        // Whole buffer is still mirrored; the window moves to the mirrored passage.
        expect(reversedData[0]).toBe(31);
        expect(publishedClip?.audioOffsetBeats).toBe(2);
        const playbackStartSample = (publishedClip?.audioOffsetBeats ?? 0) * sampleRate;
        const originalWindowLastSample = 1 * sampleRate + 1 * sampleRate - 1;
        expect(reversedData[playbackStartSample]).toBe(originalData[originalWindowLastSample]);
    });

    it('remaps a zero-offset right-trimmed clip to a nonzero playback offset', () => {
        const sampleRate = 8;
        const sourceSamples = 32;
        const originalData = new Float32Array(sourceSamples);
        for (let index = 0; index < sourceSamples; index++) {
            originalData[index] = index;
        }
        const reversedData = new Float32Array(sourceSamples);
        const mockClip = {
            id: 'c1',
            type: 'audio',
            audioBufferId: 'buf1',
            name: 'Sample',
            startBeat: 0,
            endBeat: 2,
            audioOffsetBeats: 0,
        };
        let publishedClip: typeof mockClip | undefined;
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [mockClip] }],
        });
        mocks.updateClip.mockImplementation(
            (_clipId: string, updater: (candidate: typeof mockClip) => typeof mockClip) => {
                publishedClip = updater(mockClip);
                return true;
            }
        );
        mocks.getCachedAudioBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            sampleRate,
            getChannelData: vi.fn(() => originalData),
        });
        mockCtx.createBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            getChannelData: vi.fn(() => reversedData),
        });

        reverseClip('c1');

        expect(publishedClip?.audioOffsetBeats).toBe(2);
        const playbackStartSample = (publishedClip?.audioOffsetBeats ?? 0) * sampleRate;
        const originalWindowLastSample = 0 * sampleRate + 2 * sampleRate - 1;
        expect(reversedData[playbackStartSample]).toBe(originalData[originalWindowLastSample]);
    });

    it('uses endBeat minus startBeat for clip length when startBeat is not zero', () => {
        const sampleRate = 8;
        const sourceSamples = 32;
        const originalData = new Float32Array(sourceSamples);
        for (let index = 0; index < sourceSamples; index++) {
            originalData[index] = index;
        }
        const reversedData = new Float32Array(sourceSamples);
        const mockClip = {
            id: 'c1',
            type: 'audio',
            audioBufferId: 'buf1',
            name: 'Sample',
            startBeat: 4,
            endBeat: 5,
            audioOffsetBeats: 1,
        };
        let publishedClip: typeof mockClip | undefined;
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [mockClip] }],
        });
        mocks.updateClip.mockImplementation(
            (_clipId: string, updater: (candidate: typeof mockClip) => typeof mockClip) => {
                publishedClip = updater(mockClip);
                return true;
            }
        );
        mocks.getCachedAudioBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            sampleRate,
            getChannelData: vi.fn(() => originalData),
        });
        mockCtx.createBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            getChannelData: vi.fn(() => reversedData),
        });

        reverseClip('c1');

        expect(publishedClip?.audioOffsetBeats).toBe(2);
        const playbackStartSample = (publishedClip?.audioOffsetBeats ?? 0) * sampleRate;
        const originalWindowLastSample = 1 * sampleRate + 1 * sampleRate - 1;
        expect(reversedData[playbackStartSample]).toBe(originalData[originalWindowLastSample]);
    });

    it('remaps a stretched clip window by source beats consumed at the stretch ratio', () => {
        // 60 BPM → 1 s/beat. sampleRate 8 → 8 samples/beat. 64-sample buffer = 8 beats.
        const sampleRate = 8;
        const sourceSamples = 64;
        const originalData = new Float32Array(sourceSamples);
        for (let index = 0; index < sourceSamples; index++) {
            originalData[index] = index;
        }
        const reversedData = new Float32Array(sourceSamples);
        const mockClip = {
            id: 'c1',
            type: 'audio',
            audioBufferId: 'buf1',
            name: 'Sample',
            startBeat: 0,
            endBeat: 2,
            audioOffsetBeats: 0,
            stretchMode: 'timestretch' as const,
            stretchRatio: 2,
        };
        let publishedClip: typeof mockClip | undefined;
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [mockClip] }],
        });
        mocks.updateClip.mockImplementation(
            (_clipId: string, updater: (candidate: typeof mockClip) => typeof mockClip) => {
                publishedClip = updater(mockClip);
                return true;
            }
        );
        mocks.getCachedAudioBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            sampleRate,
            getChannelData: vi.fn(() => originalData),
        });
        mockCtx.createBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            getChannelData: vi.fn(() => reversedData),
        });

        reverseClip('c1');

        expect(reversedData[0]).toBe(63);
        expect(publishedClip?.audioOffsetBeats).toBe(4);
    });

    it('uses unstretched clip length when stretchMode is off', () => {
        const sampleRate = 8;
        const sourceSamples = 64;
        const originalData = new Float32Array(sourceSamples);
        const reversedData = new Float32Array(sourceSamples);
        const mockClip = {
            id: 'c1',
            type: 'audio',
            audioBufferId: 'buf1',
            name: 'Sample',
            startBeat: 0,
            endBeat: 2,
            audioOffsetBeats: 0,
            stretchMode: 'off' as const,
            stretchRatio: 2,
        };
        let publishedClip: typeof mockClip | undefined;
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [mockClip] }],
        });
        mocks.updateClip.mockImplementation(
            (_clipId: string, updater: (candidate: typeof mockClip) => typeof mockClip) => {
                publishedClip = updater(mockClip);
                return true;
            }
        );
        mocks.getCachedAudioBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            sampleRate,
            getChannelData: vi.fn(() => originalData),
        });
        mockCtx.createBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            getChannelData: vi.fn(() => reversedData),
        });

        reverseClip('c1');

        expect(publishedClip?.audioOffsetBeats).toBe(6);
    });

    it('uses unstretched clip length when stretchMode is absent', () => {
        const sampleRate = 8;
        const sourceSamples = 64;
        const originalData = new Float32Array(sourceSamples);
        const reversedData = new Float32Array(sourceSamples);
        const mockClip = {
            id: 'c1',
            type: 'audio',
            audioBufferId: 'buf1',
            name: 'Sample',
            startBeat: 0,
            endBeat: 2,
            audioOffsetBeats: 0,
            stretchRatio: 2,
        };
        let publishedClip: typeof mockClip | undefined;
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [mockClip] }],
        });
        mocks.updateClip.mockImplementation(
            (_clipId: string, updater: (candidate: typeof mockClip) => typeof mockClip) => {
                publishedClip = updater(mockClip);
                return true;
            }
        );
        mocks.getCachedAudioBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            sampleRate,
            getChannelData: vi.fn(() => originalData),
        });
        mockCtx.createBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            getChannelData: vi.fn(() => reversedData),
        });

        reverseClip('c1');

        expect(publishedClip?.audioOffsetBeats).toBe(6);
    });

    it('remaps audioOffsetBeats using the tempo map at the clip start beat', () => {
        const sampleRate = 8;
        const sourceSamples = 32;
        const originalData = new Float32Array(sourceSamples);
        const reversedData = new Float32Array(sourceSamples);
        const mockClip = {
            id: 'c1',
            type: 'audio',
            audioBufferId: 'buf1',
            name: 'Sample',
            startBeat: 0,
            endBeat: 1,
            audioOffsetBeats: 1,
        };
        let publishedClip: typeof mockClip | undefined;
        mocks.transportTempo = 60;
        mocks.tempoMapChanges = [{ beat: 0, tempo: 120, curve: 'instant' as const }];
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [mockClip] }],
        });
        mocks.updateClip.mockImplementation(
            (_clipId: string, updater: (candidate: typeof mockClip) => typeof mockClip) => {
                publishedClip = updater(mockClip);
                return true;
            }
        );
        mocks.getCachedAudioBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            sampleRate,
            getChannelData: vi.fn(() => originalData),
        });
        mockCtx.createBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: sourceSamples,
            getChannelData: vi.fn(() => reversedData),
        });

        reverseClip('c1');

        expect(mocks.readTempoAtBeat).toHaveBeenCalledWith(expect.objectContaining({ beat: 0, defaultTempo: 60 }));
        expect(publishedClip?.audioOffsetBeats).toBe(6);
    });

    it('clears the clip pitch contour after a successful reverse because the audio changed', () => {
        const mockClip = { id: 'c1', type: 'audio', audioBufferId: 'buf1', name: 'Sample' };
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [mockClip] }],
        });
        mocks.updateClip.mockImplementation(
            (_clipId: string, updater: (candidate: typeof mockClip) => typeof mockClip) => {
                updater(mockClip);
                return true;
            }
        );
        mocks.getCachedAudioBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: 4,
            sampleRate: 44100,
            getChannelData: vi.fn(() => new Float32Array(4)),
        });
        mockCtx.createBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: 4,
            getChannelData: vi.fn(() => new Float32Array(4)),
        });

        reverseClip('c1');

        expect(mocks.clearClipPitchAnalysis).toHaveBeenCalledWith('c1');
    });

    it('keeps the pitch contour when the clip cannot be reversed', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [{ id: 'c1', type: 'midi' }] }],
        });

        reverseClip('c1');

        expect(mocks.clearClipPitchAnalysis).not.toHaveBeenCalled();
    });

    it('does not publish cache or contour effects when the eligible update is not committed', () => {
        const mockClip = { id: 'c1', type: 'audio', audioBufferId: 'buf1', name: 'Sample' };
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [mockClip] }],
        });
        mocks.getCachedAudioBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: 4,
            sampleRate: 44100,
            getChannelData: vi.fn(() => new Float32Array(4)),
        });
        mockCtx.createBuffer.mockReturnValue({
            getChannelData: vi.fn(() => new Float32Array(4)),
        });
        mocks.updateClip.mockReturnValue(false);

        const didWrite = reverseClip('c1');

        expect(didWrite).toBe(false);
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.clearClipPitchAnalysis).not.toHaveBeenCalled();
    });

    it('bails if clip is not found or not audio', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [{ id: 'c1', type: 'midi' }] }],
        });

        reverseClip('c1');
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
    });

    it('rejects an ineligible owner before Web Audio, cache, update, or contour effects', () => {
        mocks.resolveEligibleClipWriteTarget.mockReturnValue({ status: 'ineligible' });
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [{ id: 'c1', type: 'audio', audioBufferId: 'buf1', name: 'Sample' }] }],
        });

        const didWrite = reverseClip('c1');

        expect(didWrite).toBe(false);
        expect(mocks.getCachedAudioBuffer).not.toHaveBeenCalled();
        expect(mockCtx.createBuffer).not.toHaveBeenCalled();
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.updateClip).not.toHaveBeenCalled();
        expect(mocks.clearClipPitchAnalysis).not.toHaveBeenCalled();
    });

    it('rejects when the track store has not loaded', () => {
        mocks.getTrackState.mockReturnValue(null);

        const didWrite = reverseClip('c1');

        expect(didWrite).toBe(false);
        expect(mocks.getCachedAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.updateClip).not.toHaveBeenCalled();
    });

    it('rejects when the source buffer is not cached', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [{ id: 'c1', type: 'audio', audioBufferId: 'buf1', name: 'Sample' }] }],
        });
        mocks.getCachedAudioBuffer.mockReturnValue(null);

        const didWrite = reverseClip('c1');

        expect(didWrite).toBe(false);
        expect(mockCtx.createBuffer).not.toHaveBeenCalled();
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.updateClip).not.toHaveBeenCalled();
    });

    it.each(['', '   '])('refuses blank reversedBufferId %j before audio allocation, cache, or clip writes', (id) => {
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [{ id: 'c1', type: 'audio', audioBufferId: 'buf1', name: 'Sample' }] }],
        });
        stubCachedAudioBuffer(['buf1']);

        const didWrite = reverseClip('c1', id);

        expect(didWrite).toBe(false);
        expect(mockCtx.createBuffer).not.toHaveBeenCalled();
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.updateClip).not.toHaveBeenCalled();
        expect(mocks.clearClipPitchAnalysis).not.toHaveBeenCalled();
    });

    it.each(['buf1', 'foreign'])('refuses a reversedBufferId %s already present in the audio cache', (existingId) => {
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [{ id: 'c1', type: 'audio', audioBufferId: 'buf1', name: 'Sample' }] }],
        });
        stubCachedAudioBuffer(['buf1', 'foreign']);

        const didWrite = reverseClip('c1', existingId);

        expect(didWrite).toBe(false);
        expect(mockCtx.createBuffer).not.toHaveBeenCalled();
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.updateClip).not.toHaveBeenCalled();
        expect(mocks.clearClipPitchAnalysis).not.toHaveBeenCalled();
    });

    it('refuses a reversedBufferId held by another clip in getTrackState even when evicted from the cache', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [
                {
                    id: 'track-1',
                    clips: [
                        { id: 'c1', type: 'audio', audioBufferId: 'buf1', name: 'Sample' },
                        { id: 'c2', type: 'audio', audioBufferId: 'evicted-other', name: 'Other' },
                    ],
                },
            ],
        });
        stubCachedAudioBuffer(['buf1']);

        const didWrite = reverseClip('c1', 'evicted-other');

        expect(didWrite).toBe(false);
        expect(mockCtx.createBuffer).not.toHaveBeenCalled();
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.updateClip).not.toHaveBeenCalled();
        expect(mocks.clearClipPitchAnalysis).not.toHaveBeenCalled();
    });

    it('refuses a reversedBufferId referenced in undoHistoryStore even when evicted from the cache', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [{ id: 'c1', type: 'audio', audioBufferId: 'buf1', name: 'Sample' }] }],
        });
        stubCachedAudioBuffer(['buf1']);
        undoHistoryStore.set({
            past: [
                {
                    id: 'earlier-reverse',
                    label: 'Reverse clip',
                    timestamp: 0,
                    source: 'manual',
                    kind: 'action',
                    action: { type: 'reverseClip', payload: { clipId: 'other', reversedBufferId: 'history-only' } },
                    inverseAction: {
                        type: 'restoreReversedClip',
                        payload: {
                            clipId: 'other',
                            expectedAudioBufferId: 'history-only',
                            audioBufferId: 'buf1',
                            name: 'Other',
                        },
                    },
                    redoAction: {
                        type: 'restoreReversedClip',
                        payload: {
                            clipId: 'other',
                            expectedAudioBufferId: 'buf1',
                            audioBufferId: 'history-only',
                            name: 'Other (reversed)',
                        },
                    },
                },
            ],
            future: [],
        });

        try {
            const didWrite = reverseClip('c1', 'history-only');

            expect(didWrite).toBe(false);
            expect(mockCtx.createBuffer).not.toHaveBeenCalled();
            expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
            expect(mocks.updateClip).not.toHaveBeenCalled();
            expect(mocks.clearClipPitchAnalysis).not.toHaveBeenCalled();
        } finally {
            undoHistoryStore.set({ past: [], future: [] });
        }
    });

    it('refuses a reversedBufferId held by an inactive arrangement and succeeds with a fresh id', () => {
        const mockClip = { id: 'c1', type: 'audio', audioBufferId: 'buf1', name: 'Sample' };
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'track-1', clips: [mockClip] }],
        });
        stubCachedAudioBuffer(['buf1']);
        mocks.updateClip.mockImplementation(
            (_clipId: string, updater: (candidate: typeof mockClip) => typeof mockClip) => {
                updater(mockClip);
                return true;
            }
        );
        mockCtx.createBuffer.mockReturnValue({
            numberOfChannels: 1,
            length: 4,
            getChannelData: vi.fn(() => new Float32Array(4)),
        });
        arrangementStore.set({
            activeArrangementId: defaultArrangementId,
            arrangements: [
                {
                    id: defaultArrangementId,
                    name: 'Arrangement 1',
                    tracks: { tracks: [], selectedTrackId: null },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
                {
                    id: 'arr-inactive',
                    name: 'Arrangement 2',
                    tracks: {
                        tracks: [
                            {
                                id: 't-inactive',
                                name: 'Audio Inactive',
                                kind: 'audio',
                                muted: false,
                                soloed: false,
                                armed: false,
                                gain: 0.8,
                                pan: 0,
                                color: '#ff0000',
                                clips: [
                                    {
                                        id: 'ic1',
                                        trackId: 't-inactive',
                                        name: 'Inactive Clip',
                                        startBeat: 0,
                                        endBeat: 4,
                                        type: 'audio',
                                        audioBufferId: 'inactive-shared',
                                        fadeInBeats: 0,
                                        fadeOutBeats: 0,
                                        gain: 1,
                                        color: '#ff0000',
                                        locked: false,
                                        muted: false,
                                    },
                                ],
                                devices: [],
                                sends: [],
                                midiFx: [],
                                frozen: false,
                                freezeState: { status: 'unfrozen' },
                                parentId: null,
                                collapsed: false,
                                inputMonitoring: 'auto',
                                hidden: false,
                                disabled: false,
                                height: 80,
                                outputId: 'master',
                                automationMode: 'read',
                                groupId: null,
                                soloSafe: false,
                                notes: '',
                                inputId: null,
                                activeAlternativeId: 'alt-1',
                                alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
                                vcaGroupId: null,
                                midiOutputTrackId: null,
                                followChordTrack: false,
                            },
                        ],
                        selectedTrackId: null,
                    },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
            ],
        });

        expect(reverseClip('c1', 'inactive-shared')).toBe(false);
        expect(mockCtx.createBuffer).not.toHaveBeenCalled();
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.updateClip).not.toHaveBeenCalled();
        expect(mocks.clearClipPitchAnalysis).not.toHaveBeenCalled();

        expect(reverseClip('c1', 'fresh-id')).toBe(true);
        expect(mocks.cacheAudioBuffer).toHaveBeenCalledWith(expect.objectContaining({ bufferId: 'fresh-id' }));
        expect(mocks.updateClip).toHaveBeenCalledOnce();
        expect(mocks.clearClipPitchAnalysis).toHaveBeenCalledWith('c1');
    });

    describe('canonical source entry', () => {
        function reverseWithBuffer(
            clip: CanonicalClip,
            sourceSamples: number,
            sampleRate = 8,
            reversedBufferId = 'reversed-1',
            sourceData?: Float32Array
        ) {
            const originalData = sourceData ?? new Float32Array(sourceSamples);
            if (!sourceData) {
                for (let index = 0; index < sourceSamples; index++) {
                    originalData[index] = index / sourceSamples;
                }
            }
            const reversedData = new Float32Array(sourceSamples);
            let publishedClip: CanonicalClip | undefined;
            mocks.getTrackState.mockReturnValue({ tracks: [{ id: 'track-1', clips: [clip] }] });
            mocks.updateClip.mockImplementation(
                (_clipId: string, updater: (candidate: CanonicalClip) => CanonicalClip) => {
                    publishedClip = updater(clip);
                    return true;
                }
            );
            stubCachedAudioBuffer([clip.audioBufferId], originalData, sampleRate);
            mockCtx.createBuffer.mockReturnValue({
                numberOfChannels: 1,
                length: sourceSamples,
                getChannelData: vi.fn(() => reversedData),
            });
            const didWrite = reverseClip('c1', reversedBufferId);
            return { didWrite, publishedClip, originalData, reversedData };
        }

        const baseClip = {
            id: 'c1',
            type: 'audio' as const,
            audioBufferId: 'buf1',
            name: 'Sample',
            fadeInBeats: 0,
            fadeOutBeats: 0,
        };

        it('reverses a triplet-length loop with six repeats', () => {
            mocks.transportTempo = 120;
            const loopLength = 1 / 3;
            const clip: CanonicalClip = {
                ...baseClip,
                startBeat: loopLength,
                endBeat: loopLength + 6 * loopLength,
                audioOffsetSeconds: 0,
                loopEnabled: true,
                loopLength,
                loopOriginBeat: 0,
                audioLoopPassOriginBeat: 0,
            };

            const { didWrite, publishedClip } = reverseWithBuffer(clip, 80, 8);

            expect(didWrite).toBe(true);
            expect(publishedClip?.audioOffsetSeconds).toBeCloseTo(10 - 1 / 6, 9);
        });

        it('refuses a nonperiodic cyclic window before allocating or publishing reversed material', () => {
            const clip: CanonicalClip = {
                ...baseClip,
                startBeat: 0,
                endBeat: 5,
                audioOffsetSeconds: 0,
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 0,
            };

            const { didWrite, originalData } = reverseWithBuffer(clip, 384000, 48000);

            // The last audible frame is 47999 after the wrap at beat 4. A
            // whole-buffer mirror opening at second 3 instead reads 239999.
            expect(originalData[47999]).not.toBe(originalData[239999]);
            expect(didWrite).toBe(false);
            expect(mockCtx.createBuffer).not.toHaveBeenCalled();
            expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
            expect(mocks.updateClip).not.toHaveBeenCalled();
            expect(mocks.clearClipPitchAnalysis).not.toHaveBeenCalled();
            expect(originalData[0]).toBe(0);
            expect(originalData[383999]).toBe(Math.fround(383999 / 384000));
        });

        it('reverses one complete unadvanced loop period at the actual PCM frame boundary', () => {
            const clip: CanonicalClip = {
                ...baseClip,
                startBeat: 0,
                endBeat: 4,
                audioOffsetSeconds: 1,
                audioUnwrappedOffsetSeconds: 1,
                audioLoopStartSeconds: 1,
                audioLoopPassEntrySeconds: 1,
                audioLoopPassOriginBeat: 0,
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 0,
            };
            const { didWrite, publishedClip, originalData, reversedData } = reverseWithBuffer(clip, 384000, 48000);
            expect(didWrite).toBe(true);
            expect(publishedClip).toMatchObject({
                audioOffsetSeconds: 3,
                audioUnwrappedOffsetSeconds: 3,
                audioLoopStartSeconds: 3,
                audioLoopPassEntrySeconds: 3,
                audioLoopPassOriginBeat: 0,
                loopOriginBeat: 0,
            });
            expect(readerEntrySeconds(publishedClip!)).toBe(3);
            for (let frame = 0; frame < 192000; frame++) {
                if (reversedData[144000 + frame] !== originalData[239999 - frame]) {
                    throw new Error(`The reversed complete period diverged at frame ${frame}`);
                }
            }
            expect(originalData[48000]).toBe(48000 / 384000);
            expect(originalData[239999]).toBe(Math.fround(239999 / 384000));
        });

        it('preserves a full advanced but continuous period instead of rejecting an anchor alone', () => {
            const clip: CanonicalClip = {
                ...baseClip,
                startBeat: 1,
                endBeat: 5,
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 0,
                audioOffsetSeconds: 1,
                audioLoopPassOriginBeat: 1,
                audioLoopPassEntrySeconds: 1,
                audioLoopStartSeconds: 4,
            };
            const result = reverseWithBuffer(clip, 384000, 48000);
            expect(result.didWrite).toBe(true);
            expect(result.publishedClip?.audioOffsetSeconds).toBe(3);
            expect(result.reversedData[144000]).toBe(result.originalData[239999]);
            expect(result.reversedData[335999]).toBe(result.originalData[48000]);
        });

        it('reverses each pass of a repeated loop about its own loop body', () => {
            // 120 BPM, a 10 s source, clip [0, 4) with a 1-beat loop: before
            // reverse every pass plays source [0, 0.5); each pass must play that
            // body backwards from the mirrored entry 9.5 s.
            mocks.transportTempo = 120;
            const clip: CanonicalClip = {
                ...baseClip,
                startBeat: 0,
                endBeat: 4,
                audioOffsetSeconds: 0,
                loopEnabled: true,
                loopLength: 1,
                loopOriginBeat: 0,
            };

            const { didWrite, publishedClip, originalData, reversedData } = reverseWithBuffer(clip, 480000, 48000);

            expect(didWrite).toBe(true);
            expect(publishedClip).toMatchObject({
                loopEnabled: true,
                loopLength: 1,
                loopOriginBeat: 0,
                audioOffsetSeconds: 9.5,
            });
            const segments = projectAudioLoopPassSegments({
                clip: publishedClip!,
                loopLengthBeats: 1,
                iterationStartBeat: 0,
                iterationEndBeat: 4,
                stretchRatio: 1,
                tempoAtClipStart: 120,
                secondsAtBeat: (beat) => beat * 0.5,
            });
            expect(segments.map((segment) => segment.sourceStartSeconds)).toEqual([9.5, 9.5, 9.5, 9.5]);
            for (let frame = 0; frame < 24000; frame++) {
                if (reversedData[456000 + frame] !== originalData[23999 - frame]) {
                    throw new Error(`The reversed loop body diverged at frame ${frame}`);
                }
            }
        });

        it('reverses a repeated loop back to its original source when reversed twice', () => {
            mocks.transportTempo = 120;
            const clip: CanonicalClip = {
                ...baseClip,
                startBeat: 0,
                endBeat: 4,
                audioOffsetSeconds: 0,
                loopEnabled: true,
                loopLength: 1,
                loopOriginBeat: 0,
            };

            const first = reverseWithBuffer(clip, 480000, 48000);
            expect(first.didWrite).toBe(true);

            const second = reverseWithBuffer(first.publishedClip!, 480000, 48000, 'reversed-2', first.reversedData);
            expect(second.didWrite).toBe(true);
            expect(second.publishedClip).toMatchObject({
                loopEnabled: true,
                loopLength: 1,
                loopOriginBeat: 0,
                audioOffsetSeconds: 0,
            });
            expect(second.reversedData[0]).toBe(first.originalData[0]);
            expect(second.reversedData[479999]).toBe(first.originalData[479999]);
        });

        it('mirrors the stretched source span of each pass, not the timeline span', () => {
            mocks.transportTempo = 120;
            const clip: CanonicalClip = {
                ...baseClip,
                startBeat: 0,
                endBeat: 4,
                audioOffsetSeconds: 0,
                loopEnabled: true,
                loopLength: 1,
                loopOriginBeat: 0,
                stretchMode: 'timestretch',
                stretchRatio: 0.5,
            };

            const { didWrite, publishedClip } = reverseWithBuffer(clip, 480000, 48000);

            expect(didWrite).toBe(true);
            expect(publishedClip?.audioOffsetSeconds).toBe(9.75);
            const segments = projectAudioLoopPassSegments({
                clip: publishedClip!,
                loopLengthBeats: 1,
                iterationStartBeat: 0,
                iterationEndBeat: 4,
                stretchRatio: 0.5,
                tempoAtClipStart: 120,
                secondsAtBeat: (beat) => beat * 0.5,
            });
            expect(segments.map((segment) => segment.sourceStartSeconds)).toEqual([9.75, 9.75, 9.75, 9.75]);
        });

        it('refuses a repeated loop whose passes consume different source spans', () => {
            mocks.transportTempo = 120;
            mocks.tempoMapChanges = [
                { beat: 0, tempo: 120, curve: 'instant' },
                { beat: 2, tempo: 60, curve: 'instant' },
            ];
            const clip: CanonicalClip = {
                ...baseClip,
                startBeat: 0,
                endBeat: 4,
                audioOffsetSeconds: 0,
                loopEnabled: true,
                loopLength: 1,
                loopOriginBeat: 0,
            };

            const { didWrite } = reverseWithBuffer(clip, 480000, 48000);

            expect(didWrite).toBe(false);
            expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        });

        it('refuses a currently linear partial period whose mirrored repeat would exceed the buffer', () => {
            const clip: CanonicalClip = {
                ...baseClip,
                startBeat: 0,
                endBeat: 2,
                loopEnabled: true,
                loopLength: 4,
                audioOffsetSeconds: 0,
            };
            // The visible [0,2) could mirror at E6 in D8, but preserving L4
            // would extend that fresh source window to10, past the material.
            expect(8 - 2 + 4).toBeGreaterThan(8);
            const extendedClip: CanonicalClip = { ...clip, endBeat: 4 };
            expect(
                projectAudioLoopPassSegments({
                    clip: extendedClip,
                    loopLengthBeats: 4,
                    iterationStartBeat: 0,
                    iterationEndBeat: 4,
                    stretchRatio: 1,
                    tempoAtClipStart: 60,
                    secondsAtBeat: integratedSecondsAtBeat,
                })
            ).toEqual([{ startOffsetBeats: 0, endOffsetBeats: 4, sourceStartSeconds: 0 }]);
            expect(reverseWithBuffer(clip, 384000, 48000).didWrite).toBe(false);
            expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        });

        it('mirrors the entry across a tempo change so the readers play the original window backwards', () => {
            // 120 BPM to beat 2, then 60: the span [1, 3) is 0.5 s + 1 s of song
            // time. Entering at 0.5 s the readers leave at 2 s, so in the 4 s
            // mirrored buffer the passage opens at 4 − 2 = 2 s. A flat reading at
            // either tempo (1 s or 2 s of span) lands elsewhere.
            mocks.transportTempo = 120;
            mocks.tempoMapChanges = [
                { beat: 0, tempo: 120, curve: 'instant' },
                { beat: 2, tempo: 60, curve: 'instant' },
            ];
            const clip: CanonicalClip = {
                ...baseClip,
                startBeat: 1,
                endBeat: 3,
                audioOffsetBeats: 9,
                audioOffsetSeconds: 0.5,
            };

            const { didWrite, publishedClip, originalData, reversedData } = reverseWithBuffer(clip, 32);

            expect(didWrite).toBe(true);
            expect(publishedClip?.audioOffsetSeconds).toBeCloseTo(2, 12);
            expect(readerEntrySeconds(publishedClip!)).toBeCloseTo(2, 12);
            // The first reversed sample the readers play is the last sample of
            // the window they played forwards, which ended at source second 2.
            expect(reversedData[2 * 8]).toBe(originalData[2 * 8 - 1]);
            for (const key of [
                'audioUnwrappedOffsetSeconds',
                'audioLoopStartSeconds',
                'audioLoopPassEntrySeconds',
                'audioLoopPassOriginBeat',
            ]) {
                expect(Object.hasOwn(publishedClip!, key)).toBe(false);
            }
        });

        it('mirrors the window the stretched readers consume, not the timeline span', () => {
            // Two beats at 60 BPM read 1 s of source at ratio 0.5: [0.5, 1.5)
            // mirrors to [2.5, 3.5) in the 4 s buffer.
            const clip: CanonicalClip = {
                ...baseClip,
                startBeat: 0,
                endBeat: 2,
                audioOffsetSeconds: 0.5,
                stretchMode: 'timestretch',
                stretchRatio: 0.5,
            };

            const { publishedClip } = reverseWithBuffer(clip, 32);

            expect(publishedClip?.audioOffsetSeconds).toBeCloseTo(2.5, 12);
            expect(readerEntrySeconds(publishedClip!)).toBeCloseTo(2.5, 12);
        });

        it('refuses the original independent head and reset whose visible traversal is discontinuous', () => {
            // A looped clip [2, 6) entering at 1 s reads to 5 s; the 8 s buffer
            // mirrors that passage to open at 3 s, and the loop grid opens there.
            const clip: CanonicalClip = {
                ...baseClip,
                startBeat: 2,
                endBeat: 6,
                audioOffsetSeconds: 1,
                audioUnwrappedOffsetSeconds: 0.75,
                audioLoopStartSeconds: 0.5,
                audioLoopPassEntrySeconds: 0.9,
                audioLoopPassOriginBeat: 1,
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 1,
            };

            const { publishedClip } = reverseWithBuffer(clip, 64);

            expect(publishedClip).toBeUndefined();
            const segments = projectAudioLoopPassSegments({
                clip,
                loopLengthBeats: 4,
                iterationStartBeat: 2,
                iterationEndBeat: 6,
                stretchRatio: 1,
                tempoAtClipStart: 60,
                secondsAtBeat: integratedSecondsAtBeat,
            });
            expect(segments.map((segment) => segment.sourceStartSeconds)).toEqual([1, 0.9]);
            expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
            expect(mocks.clearClipPitchAnalysis).not.toHaveBeenCalled();
        });

        it('restores the original entry when the mirrored clip is reversed again', () => {
            mocks.transportTempo = 120;
            mocks.tempoMapChanges = [
                { beat: 0, tempo: 120, curve: 'instant' },
                { beat: 2, tempo: 60, curve: 'instant' },
            ];
            const clip: CanonicalClip = { ...baseClip, startBeat: 1, endBeat: 3, audioOffsetSeconds: 0.5 };

            const first = reverseWithBuffer(clip, 32).publishedClip!;
            const second = reverseWithBuffer(first, 32, 8, 'reversed-2').publishedClip!;

            expect(second.audioOffsetSeconds).toBeCloseTo(0.5, 12);
        });

        it('refuses a canonical entry it cannot mirror rather than keeping the old entry', () => {
            const clip: CanonicalClip = {
                ...baseClip,
                startBeat: 0,
                endBeat: 1,
                audioOffsetSeconds: Number.NaN,
            };

            const { didWrite } = reverseWithBuffer(clip, 32);

            expect(didWrite).toBe(false);
            expect(mocks.updateClip).not.toHaveBeenCalled();
            expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        });

        it('keeps a beat-only clip free of canonical fields', () => {
            const clip: CanonicalClip = { ...baseClip, startBeat: 0, endBeat: 1, audioOffsetBeats: 1 };

            const { publishedClip } = reverseWithBuffer(clip, 32);

            expect(publishedClip?.audioOffsetBeats).toBe(2);
            expect(Object.hasOwn(publishedClip!, 'audioOffsetSeconds')).toBe(false);
        });

        it('remaps a beat-only repeated loop about one loop body', () => {
            // 120 BPM, a 10 s source (80 samples at 8 Hz), clip [0, 4) looped
            // every beat: the reversed window is the 1-beat loop body, not the
            // 4-beat clip span, so the legacy offset lands at 20 − 0 − 1 = 19.
            mocks.transportTempo = 120;
            const clip: CanonicalClip = {
                ...baseClip,
                startBeat: 0,
                endBeat: 4,
                audioOffsetBeats: 0,
                loopEnabled: true,
                loopLength: 1,
                loopOriginBeat: 0,
            };

            const { didWrite, publishedClip } = reverseWithBuffer(clip, 80, 8);

            expect(didWrite).toBe(true);
            expect(publishedClip?.audioOffsetBeats).toBe(19);
            expect(Object.hasOwn(publishedClip!, 'audioOffsetSeconds')).toBe(false);
        });

        it('mirrors the integrated loop-body span of a beat-only repeated loop under a periodic tempo map', () => {
            // 120 BPM for the first three quarters of a beat, 240 for the last
            // quarter: one beat is 0.4375 s, so the 1-beat loop body reads
            // 0.4375 s of source. Mirrored in a 10 s buffer from 0 s it opens
            // at 10 − 0.4375 = 9.5625 s = 19.125 beats at the clip-start tempo
            // (120). A flat reading uses 1 beat = 0.5 s and opens at 19 beats.
            mocks.transportTempo = 120;
            mocks.tempoMapChanges = [
                { beat: 0, tempo: 120, curve: 'instant' },
                { beat: 0.75, tempo: 240, curve: 'instant' },
                { beat: 1, tempo: 120, curve: 'instant' },
                { beat: 1.75, tempo: 240, curve: 'instant' },
            ];
            const clip: CanonicalClip = {
                ...baseClip,
                startBeat: 0,
                endBeat: 2,
                audioOffsetBeats: 0,
                loopEnabled: true,
                loopLength: 1,
                loopOriginBeat: 0,
            };

            const { didWrite, publishedClip, reversedData } = reverseWithBuffer(clip, 480000, 48000);

            expect(didWrite).toBe(true);
            expect(publishedClip?.audioOffsetBeats).toBeCloseTo(19.125, 12);
            expect(Object.hasOwn(publishedClip!, 'audioOffsetSeconds')).toBe(false);
            expect(publishedClip).toMatchObject({ loopEnabled: true, loopLength: 1, loopOriginBeat: 0 });
            const segments = projectAudioLoopPassSegments({
                clip: publishedClip!,
                loopLengthBeats: 1,
                iterationStartBeat: 0,
                iterationEndBeat: 2,
                stretchRatio: 1,
                tempoAtClipStart: 120,
                secondsAtBeat: integratedSecondsAtBeat,
            });
            expect(segments.map((segment) => segment.sourceStartSeconds)).toEqual([9.5625, 9.5625]);

            const second = reverseWithBuffer(publishedClip!, 480000, 48000, 'reversed-2', reversedData);

            expect(second.didWrite).toBe(true);
            expect(second.publishedClip?.audioOffsetBeats).toBe(0);
        });

        it('agrees with the canonical loop-body entry for a repeated loop under a periodic tempo map', () => {
            mocks.transportTempo = 120;
            mocks.tempoMapChanges = [
                { beat: 0, tempo: 120, curve: 'instant' },
                { beat: 0.75, tempo: 240, curve: 'instant' },
                { beat: 1, tempo: 120, curve: 'instant' },
                { beat: 1.75, tempo: 240, curve: 'instant' },
            ];
            const clip: CanonicalClip = {
                ...baseClip,
                startBeat: 0,
                endBeat: 2,
                audioOffsetBeats: 0,
                audioOffsetSeconds: 0,
                loopEnabled: true,
                loopLength: 1,
                loopOriginBeat: 0,
            };

            const { didWrite, publishedClip } = reverseWithBuffer(clip, 480000, 48000);

            expect(didWrite).toBe(true);
            expect(publishedClip?.audioOffsetSeconds).toBeCloseTo(9.5625, 12);
            expect(publishedClip?.audioOffsetBeats).toBeCloseTo(19.125, 12);
        });
    });
});

describe('reversedClipAudioSource with repeat starts that round', () => {
    const bufferSeconds = 10;
    const tempo = 120;
    const sampleSeconds = 1 / 48000;
    const secondsAtBeat = (beat: number) => (beat * 60) / tempo;

    function loopedClip(loopLength: number, origin: number, passesPastOrigin: number, repeats: number) {
        const startBeat = origin + passesPastOrigin * loopLength;
        return {
            startBeat,
            endBeat: startBeat + repeats * loopLength,
            audioOffsetSeconds: 0,
            audioLoopStartSeconds: 0,
            audioLoopPassEntrySeconds: 0,
            audioLoopPassOriginBeat: origin,
            loopEnabled: true,
            loopLength,
            loopOriginBeat: origin,
        };
    }

    function mirror(clip: Parameters<typeof reversedClipAudioSource>[0]) {
        return reversedClipAudioSource(clip, bufferSeconds, secondsAtBeat, tempo);
    }

    /** One third of a beat past the grid origin, six repeats. */
    const tripletClip = loopedClip(1 / 3, 0, 1, 6);
    const tripletBodySeconds = 1 / 6;

    it.each([1 / 3, 2 / 3, 4 / 3, 0.8])('refuses no clip whose repeats play one source, loop length %f', (length) => {
        const refused: string[] = [];
        for (const origin of [0, 10000]) {
            for (let passes = 0; passes < 12; passes++) {
                for (let repeats = 1; repeats <= 6; repeats++) {
                    if (mirror(loopedClip(length, origin, passes, repeats)) === null) {
                        refused.push(`origin ${origin}, ${passes} passes, ${repeats} repeats`);
                    }
                }
            }
        }

        expect(refused).toEqual([]);
    });

    it('mirrors the six-repeat triplet entry about the loop body exit', () => {
        const entrySeconds = mirror(tripletClip)?.audioOffsetSeconds;

        expect(entrySeconds).toBeCloseTo(bufferSeconds - tripletBodySeconds, 9);
    });

    it('returns the original entry when reversed twice', () => {
        const original = { ...tripletClip, audioOffsetSeconds: 0.5, audioLoopStartSeconds: 0.5 };
        const clip = { ...original, audioLoopPassEntrySeconds: 0.5 };
        const reversed = mirror(clip);

        const restored = mirror({ ...clip, ...reversed, loopOriginBeat: clip.startBeat });

        expect(restored?.audioOffsetSeconds).toBeCloseTo(0.5, 9);
    });

    it.each(['audioLoopPassEntrySeconds', 'audioOffsetSeconds'] as const)(
        'refuses repeats that enter one sample apart through %s',
        (field) => {
            expect(mirror({ ...tripletClip, [field]: sampleSeconds })).toBeNull();
        }
    );

    it('refuses a wrap that enters one sample away from the continuous read', () => {
        // The grid sits half a loop behind each clip start, so every pass wraps once.
        const loopLength = 1 / 3;
        const phased = { ...tripletClip, loopOriginBeat: -loopLength / 2 };
        const continuousWrapSeconds = secondsAtBeat(loopLength / 2);

        expect(mirror({ ...phased, audioLoopStartSeconds: continuousWrapSeconds })).not.toBeNull();
        expect(mirror({ ...phased, audioLoopStartSeconds: continuousWrapSeconds + sampleSeconds })).toBeNull();
    });

    it('refuses a clip that holds a non-whole number of repeats', () => {
        expect(mirror(loopedClip(1 / 3, 0, 1, 5.5))).toBeNull();
    });

    it('refuses a source second that is not a number', () => {
        expect(mirror({ ...tripletClip, audioLoopPassEntrySeconds: Number.NaN })).toBeNull();
    });

    it('mirrors a quarter-beat loop to exact fields', () => {
        expect(mirror(loopedClip(0.25, 0, 1, 6))).toStrictEqual({
            audioOffsetSeconds: 9.875,
            audioLoopStartSeconds: 9.875,
            audioLoopPassEntrySeconds: 9.875,
            audioLoopPassOriginBeat: 0.25,
        });
    });
});
