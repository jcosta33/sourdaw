import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { TrackDummy } from '../../__tests__/TrackDummy';
import { type Clip, type Track } from '../../models/Track';
import { type TrackState } from '../../repositories/track/getTrackState';
import { setWarpState, warpStates } from '../../stores/warpStates';
import { prepareStripSilence } from '../prepareStripSilence';

const mocks = vi.hoisted(() => ({
    getAutomationLanes: vi.fn<() => unknown[]>(() => []),
    getCachedAudioBuffer: vi.fn<(input: { bufferId: string }) => AudioBuffer | null>(),
    getTrackState: vi.fn<() => TrackState | null>(),
    resolveEligibleClipWriteTarget: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getCachedAudioBuffer: mocks.getCachedAudioBuffer,
}));

vi.mock('#/modules/Automation/useCases', () => ({
    getAutomationLanes: mocks.getAutomationLanes,
}));

vi.mock('../../repositories/track/getTrackState', () => ({
    getTrackState: mocks.getTrackState,
}));

vi.mock('../../stores/resolveEligibleClipWriteTarget', () => ({
    resolveEligibleClipWriteTarget: mocks.resolveEligibleClipWriteTarget,
}));

function createTrackWithClips(clips: Clip[]): Track {
    return TrackDummy.create({ id: 'track-1', clips });
}

function createTrackState(track: Track): TrackState {
    return { tracks: [track], selectedTrackId: 'track-1', ghostClips: [] };
}

/**
 * The clip-to-buffer mapping runs through tempo (`audioOffsetBeats` and the
 * clip's span are beats; the buffer is samples), so every fixture pins one.
 * At 600 BPM a beat is 0.1s, which at the fixtures' 100 Hz sample rate is
 * exactly 10 samples per beat — the 1 sample : 0.1 beat scale these buffers
 * are written against.
 */
const FIXTURE_TEMPO = 600;
const SAMPLES_PER_BEAT = 10;

function createTestAudioBuffer(
    data: Float32Array<ArrayBuffer> | readonly Float32Array<ArrayBuffer>[],
    sampleRate = 100
): AudioBuffer {
    const channels = data instanceof Float32Array ? [data] : data;
    const channelData = channels[0]!;
    return {
        copyFromChannel: (destination, channelNumber, startInChannel = 0) => {
            destination.set(channels[channelNumber]!.subarray(startInChannel, startInChannel + destination.length));
        },
        copyToChannel: (source, channelNumber, startInChannel = 0) => {
            channels[channelNumber]!.set(source, startInChannel);
        },
        duration: channelData.length / sampleRate,
        getChannelData: (channel) => channels[channel]!,
        length: channelData.length,
        numberOfChannels: channels.length,
        sampleRate,
    };
}

describe('prepareStripSilence', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        warpStates.clear();
        transportStore.set({ ...defaultTransportState, tempo: FIXTURE_TEMPO });
        tempoMapStore.set({ changes: [] });
        mocks.getAutomationLanes.mockReturnValue([]);
        mocks.resolveEligibleClipWriteTarget.mockReturnValue({
            status: 'eligible',
            trackId: 'track-1',
            clipId: 'clip-1',
        });
    });

    afterEach(() => {
        warpStates.clear();
        transportStore.set(defaultTransportState);
        tempoMapStore.set({ changes: [] });
    });

    it('returns null when track state is missing', () => {
        mocks.getTrackState.mockReturnValue(null);

        expect(prepareStripSilence({ clipId: 'clip-1' })).toBeNull();
        expect(mocks.getCachedAudioBuffer).not.toHaveBeenCalled();
    });

    it('returns null when the clip is missing', () => {
        const clip = ClipDummy.create({ id: 'other-clip', audioBufferId: 'buf-1' });
        mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));

        expect(prepareStripSilence({ clipId: 'clip-1' })).toBeNull();
        expect(mocks.getCachedAudioBuffer).not.toHaveBeenCalled();
    });

    it('returns null when the clip is not audio', () => {
        const clip = ClipDummy.create({ id: 'clip-1', type: 'midi', audioBufferId: 'buf-1' });
        mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));

        expect(prepareStripSilence({ clipId: 'clip-1' })).toBeNull();
        expect(mocks.getCachedAudioBuffer).not.toHaveBeenCalled();
    });

    it('returns null when the audio clip has no buffer id', () => {
        const clip = ClipDummy.create({ id: 'clip-1', audioBufferId: undefined });
        mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));

        expect(prepareStripSilence({ clipId: 'clip-1' })).toBeNull();
        expect(mocks.getCachedAudioBuffer).not.toHaveBeenCalled();
    });

    it('returns null when the owner cache has no buffer', () => {
        const clip = ClipDummy.create({ id: 'clip-1', audioBufferId: 'buf-1' });
        mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));
        mocks.getCachedAudioBuffer.mockReturnValue(null);

        expect(prepareStripSilence({ clipId: 'clip-1' })).toBeNull();
        expect(mocks.getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'buf-1' });
    });

    it('returns null when the audio has only one sound region', () => {
        const clip = ClipDummy.create({ id: 'clip-1', audioBufferId: 'buf-1' });
        const channelData = new Float32Array(100).fill(0.5);
        mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));
        mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(channelData));

        expect(prepareStripSilence({ clipId: 'clip-1' })).toBeNull();
    });

    it('splits multi-region audio into a before/after snapshot', () => {
        const clip = ClipDummy.create({ id: 'clip-1', audioBufferId: 'buf-1', startBeat: 0, endBeat: 10 });
        const track = createTrackWithClips([clip]);
        const channelData = new Float32Array(100);
        channelData.fill(0.5, 0, 20);
        channelData.fill(0.5, 60, 100);
        mocks.getTrackState.mockReturnValue(createTrackState(track));
        mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(channelData));

        const plan = prepareStripSilence({ clipId: 'clip-1' });

        expect(plan).not.toBeNull();
        expect(mocks.getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'buf-1' });
        expect(plan!.next.clips).toEqual([
            expect.objectContaining({ audioBufferId: 'buf-1', endBeat: 2, startBeat: 0 }),
            expect.objectContaining({ audioBufferId: 'buf-1', endBeat: 10, startBeat: 6 }),
        ]);
        expect(plan!.next.clips.map((clip) => clip.id)).not.toContain('clip-1');
        expect(plan!.previous.clips).toEqual([expect.objectContaining({ id: 'clip-1' })]);
        expect(plan!.newClipIds).toHaveLength(2);
    });

    describe('all-channel physical PCM islands', () => {
        function channel(...islands: [number, number, number][]): Float32Array<ArrayBuffer> {
            const samples = new Float32Array(240_000);
            for (const [startBeat, endBeat, amplitude] of islands) {
                samples.fill(amplitude, startBeat * 24_000, endBeat * 24_000);
            }
            return samples;
        }

        it.each([
            ['separated left and right', () => [channel([0, 2, 0.5], [8, 10, 0.5]), channel([4, 6, 0.5])]],
            ['channel-swapped', () => [channel([4, 6, 0.5]), channel([0, 2, 0.5], [8, 10, 0.5])]],
            ['right-only', () => [channel(), channel([0, 2, 0.5], [4, 6, 0.5], [8, 10, 0.5])]],
            [
                'anti-phase',
                () => [
                    channel([0, 2, 0.5], [4, 6, 0.5], [8, 10, 0.5]),
                    channel([0, 2, -0.5], [4, 6, -0.5], [8, 10, -0.5]),
                ],
            ],
            ['third-channel-only', () => [channel(), channel(), channel([0, 2, 0.5], [4, 6, 0.5], [8, 10, 0.5])]],
            ['mono', () => [channel([0, 2, 0.5], [4, 6, 0.5], [8, 10, 0.5])]],
        ])('retains the same three common source windows for %s material', (_label, makeChannels) => {
            transportStore.set({ ...defaultTransportState, tempo: 120 });
            const source = ClipDummy.create({
                id: 'clip-1',
                audioBufferId: 'buf-1',
                startBeat: 0,
                endBeat: 10,
                audioOffsetSeconds: 0,
            });
            const channels = makeChannels();
            const original = channels.map((samples) => samples.slice());
            mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([source])));
            mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(channels, 48_000));

            const plan = prepareStripSilence({ clipId: 'clip-1', threshold: -40, minDuration: 0.5 });

            expect(
                plan?.next.clips.map(({ startBeat, endBeat, audioOffsetSeconds, audioBufferId }) => ({
                    startBeat,
                    endBeat,
                    audioOffsetSeconds,
                    audioBufferId,
                }))
            ).toEqual([
                { startBeat: 0, endBeat: 2, audioOffsetSeconds: 0, audioBufferId: 'buf-1' },
                { startBeat: 4, endBeat: 6, audioOffsetSeconds: 2, audioBufferId: 'buf-1' },
                { startBeat: 8, endBeat: 10, audioOffsetSeconds: 4, audioBufferId: 'buf-1' },
            ]);
            expect(channels).toEqual(original);
        });

        it.each([
            { amplitude: 0, threshold: -40 },
            { amplitude: 0.009, threshold: -40 },
            { amplitude: 1, threshold: 0 },
        ])(
            'keeps stereo peaks at or below the strict threshold unchanged ($amplitude at $threshold dB)',
            ({ amplitude, threshold }) => {
                transportStore.set({ ...defaultTransportState, tempo: 120 });
                const source = ClipDummy.create({ id: 'clip-1', audioBufferId: 'buf-1', startBeat: 0, endBeat: 10 });
                mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([source])));
                mocks.getCachedAudioBuffer.mockReturnValue(
                    createTestAudioBuffer(
                        [channel(), channel([0, 2, amplitude], [4, 6, amplitude], [8, 10, amplitude])],
                        48_000
                    )
                );
                expect(prepareStripSilence({ clipId: 'clip-1', threshold, minDuration: 0.5 })).toBeNull();
            }
        );
    });

    it('scans the clip-start-tempo source window and keeps its audible fragments in a flat region', () => {
        transportStore.set({ ...defaultTransportState, tempo: 120 });
        tempoMapStore.set({ changes: [{ id: 'slow', beat: 4, tempo: 60, curve: 'instant' }] });
        const clip = ClipDummy.create({
            id: 'clip-1',
            audioBufferId: 'buf-1',
            startBeat: 4,
            endBeat: 6,
            audioOffsetBeats: 0.5,
        });
        const channelData = new Float32Array(200);
        channelData.fill(0.5, 60, 80);
        channelData.fill(0.5, 130, 150);
        mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));
        mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(channelData));

        const plan = prepareStripSilence({ clipId: 'clip-1', minDuration: 0.2 });
        expect(plan?.next.clips).toEqual([
            expect.objectContaining({ startBeat: 4.1, endBeat: 4.3, audioOffsetBeats: 0.6 }),
            expect.objectContaining({ startBeat: 4.8, endBeat: 5, audioOffsetBeats: 1.3 }),
        ]);
    });

    describe('fades of the segments', () => {
        function segmentFades(clipFields: Partial<Clip>, soundSamples: readonly [number, number][]) {
            const clip = ClipDummy.create({
                id: 'clip-1',
                audioBufferId: 'buf-1',
                startBeat: 0,
                endBeat: 10,
                fadeInBeats: 1.5,
                fadeOutBeats: 2.5,
                ...clipFields,
            });
            const channelData = new Float32Array(700);
            for (const [start, end] of soundSamples) {
                channelData.fill(0.5, start, end);
            }
            mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));
            mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(channelData));
            const plan = prepareStripSilence({ clipId: 'clip-1' });
            return plan!.next.clips.map(({ fadeInBeats, fadeOutBeats }) => [fadeInBeats, fadeOutBeats]);
        }

        it('keeps each outer fade on the segment that reaches that clip edge and none on a cut edge', () => {
            const fades = segmentFades({}, [
                [0, 20],
                [40, 60],
                [80, 100],
            ]);

            expect(fades).toEqual([
                [1.5, 0],
                [0, 0],
                [0, 2.5],
            ]);
        });

        it('leaves no fade at a clip edge whose silence is stripped', () => {
            const fades = segmentFades({}, [
                [10, 30],
                [60, 80],
            ]);

            expect(fades).toEqual([
                [0, 0],
                [0, 0],
            ]);
        });

        // At 97 BPM the last segment's end comes back from seconds as 10.999999999999998 for a clip ending at 11.
        it('keeps the outer fade-out when the clip edge survives the tempo round trip only within tolerance', () => {
            transportStore.set({ ...defaultTransportState, tempo: 97 });

            const fades = segmentFades({ startBeat: 1, endBeat: 11 }, [
                [0, 100],
                [500, 700],
            ]);

            expect(fades).toEqual([
                [1.5, 0],
                [0, 2.5],
            ]);
        });
    });

    it('merges adjacent regions whose silence gap is below minSilenceBeats', () => {
        // clipDurationBeats = 10 over 100 samples -> 0.1 beats/sample.
        // Regions: loud 0-19, 22-41 (gap of 2 samples = 0.2 beats < 0.5 merges),
        //          then a large 40-sample gap (4 beats, not merged) to loud 82-99.
        const clip = ClipDummy.create({ id: 'clip-1', audioBufferId: 'buf-1', startBeat: 0, endBeat: 10 });
        const channelData = new Float32Array(100);
        channelData.fill(0.5, 0, 20);
        channelData.fill(0.5, 22, 42);
        channelData.fill(0.5, 82, 100);
        mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));
        mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(channelData));

        const plan = prepareStripSilence({ clipId: 'clip-1' });

        expect(plan).not.toBeNull();
        // 3 detected regions, but the first two (gap 0.2 beats) merged -> 2 clips.
        expect(plan!.next.clips).toHaveLength(2);
    });

    describe('physical source seconds across the tempo map', () => {
        function preparePhysicalClip(
            clipFields: Partial<Clip>,
            samples: Float32Array<ArrayBuffer>,
            sampleRate = 48_000
        ) {
            const clip = ClipDummy.create({
                id: 'clip-1',
                audioBufferId: 'buf-1',
                startBeat: 0,
                endBeat: 3,
                audioOffsetSeconds: 0.25,
                audioOffsetBeats: 99,
                stretchMode: 'repitch',
                stretchRatio: 2,
                ...clipFields,
            });
            mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));
            mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(samples, sampleRate));
            return prepareStripSilence({ clipId: 'clip-1', minDuration: 0.1 });
        }

        function steppedTempo(): void {
            transportStore.set({ ...defaultTransportState, tempo: 120 });
            tempoMapStore.set({
                changes: [
                    { id: 'initial', beat: 0, tempo: 120, curve: 'instant' },
                    { id: 'fast', beat: 1, tempo: 240, curve: 'instant' },
                    { id: 'normal', beat: 2, tempo: 120, curve: 'instant' },
                ],
            });
        }

        it('places literal 48 kHz islands through interior tempo changes and mints each child source entry', () => {
            steppedTempo();
            const samples = new Float32Array(144_000);
            // Independent PCM oracle: source [.75,.85), [1.5,1.6), [2.25,2.35).
            // Every island and the .25s scan entry lies on a 480-frame detector boundary.
            samples.fill(0.5, 36_000, 40_800);
            samples.fill(0.5, 72_000, 76_800);
            samples.fill(0.5, 108_000, 112_800);
            const plan = preparePhysicalClip({}, samples);
            expect(plan).not.toBeNull();
            expect(plan!.next.clips).toHaveLength(3);
            // Waveforms floor the source entry to a frame: an inverse-clock
            // residue below 1.5s incorrectly exposes frame 71999 instead of 72000.
            expect(plan!.next.clips.map((clip) => Math.floor(clip.audioOffsetSeconds! * 48_000))).toEqual([
                36_000, 72_000, 108_000,
            ]);
            const expected = [
                [0.5, 0.6, 0.75],
                [1.5, 1.7, 1.5],
                [2.5, 2.6, 2.25],
            ];
            for (const [index, clip] of plan!.next.clips.entries()) {
                expect(clip.startBeat).toBeCloseTo(expected[index]![0]!, 10);
                expect(clip.endBeat).toBeCloseTo(expected[index]![1]!, 10);
                expect(clip.audioOffsetSeconds).toBe(expected[index]![2]!);
                expect(clip.audioUnwrappedOffsetSeconds).toBeCloseTo((expected[index]![2]! - 0.25) / 2 + 0.25, 10);
            }
            expect(plan!.previous.clips[0]).toMatchObject({ audioOffsetSeconds: 0.25, audioOffsetBeats: 99 });
        });

        it('uses the integrated beat length of each silence gap when deciding whether to merge', () => {
            steppedTempo();
            const samples = new Float32Array(96_000);
            samples.fill(0.5, 36_000, 40_800);
            samples.fill(0.5, 60_000, 64_800);
            samples.fill(0.5, 84_000, 88_800);
            preparePhysicalClip({}, samples);
            // Timeline gaps [.6,1) = .4 and [1.2,2) = .8 beats. A flat 120 BPM
            // inverse calls both .4 beats and incorrectly merges the third island.
            const plan = prepareStripSilence({ clipId: 'clip-1', minDuration: 0.5 });
            expect(plan!.next.clips).toHaveLength(2);
            expect(plan!.next.clips[0]!.startBeat).toBeCloseTo(0.5, 10);
            expect(plan!.next.clips[0]!.endBeat).toBeCloseTo(1.2, 10);
            expect(plan!.next.clips[1]!.startBeat).toBeCloseTo(2, 10);
        });

        it('integrates interior tempo changes even when their total duration matches a flat map', () => {
            transportStore.set({ ...defaultTransportState, tempo: 120 });
            tempoMapStore.set({
                changes: [
                    { id: 'initial', beat: 0, tempo: 120, curve: 'instant' },
                    { id: 'fast', beat: 1, tempo: 240, curve: 'instant' },
                    { id: 'slow', beat: 2, tempo: 80, curve: 'instant' },
                    { id: 'normal', beat: 3, tempo: 120, curve: 'instant' },
                ],
            });
            const samples = new Float32Array(144_000);
            samples.fill(0.5, 36_000, 40_800);
            samples.fill(0.5, 72_000, 76_800);
            samples.fill(0.5, 108_000, 112_800);
            const plan = preparePhysicalClip({ endBeat: 4 }, samples);
            expect(plan!.next.clips).toHaveLength(3);
            expect(plan!.next.clips[1]!.startBeat).toBeCloseTo(1.5, 10);
            expect(plan!.next.clips[1]!.endBeat).toBeCloseTo(1.7, 10);
            expect(plan!.next.clips[2]!.startBeat).toBeCloseTo(2 + 1 / 3, 10);
            expect(plan!.next.clips[2]!.endBeat).toBeCloseTo(2.4, 10);
        });

        it('treats explicit source zero as authoritative over a stale legacy offset', () => {
            transportStore.set({ ...defaultTransportState, tempo: 120 });
            const samples = new Float32Array(48_000);
            samples.fill(0.5, 0, 4_800);
            samples.fill(0.5, 24_000, 28_800);
            const plan = preparePhysicalClip({ audioOffsetSeconds: 0, stretchMode: 'off', endBeat: 2 }, samples);
            expect(plan!.next.clips).toHaveLength(2);
            expect(plan!.next.clips[0]).toMatchObject({ startBeat: 0, audioOffsetSeconds: 0 });
            expect(plan!.next.clips[1]!.startBeat).toBeCloseTo(1, 10);
            expect(plan!.next.clips[1]!.audioOffsetSeconds).toBeCloseTo(0.5, 10);
        });

        it('retains signed pre-roll until source zero and ignores sound past the audible end', () => {
            steppedTempo();
            const samples = new Float32Array(96_000);
            samples.fill(0.5, 0, 4_800);
            samples.fill(0.5, 24_000, 28_800);
            samples.fill(0.5, 72_000, 76_800);
            const plan = preparePhysicalClip({ audioOffsetSeconds: -0.5, endBeat: 2 }, samples);
            expect(plan!.next.clips).toHaveLength(2);
            expect(plan!.next.clips[0]!.startBeat).toBeCloseTo(0.5, 10);
            expect(plan!.next.clips[0]!.audioOffsetSeconds).toBeCloseTo(0, 10);
            expect(plan!.next.clips[1]!.startBeat).toBeCloseTo(1, 10);
            expect(plan!.next.clips[1]!.audioOffsetSeconds).toBeCloseTo(0.5, 10);
            expect(plan!.next.clips.every((clip) => clip.endBeat <= 2)).toBe(true);
        });

        it('never detects sound beginning at the exclusive source end of the clip', () => {
            transportStore.set({ ...defaultTransportState, tempo: 120 });
            const samples = new Float32Array(96_000);
            samples.fill(0.5, 0, 4_800);
            samples.fill(0.5, 24_000, 28_800);
            expect(preparePhysicalClip({ audioOffsetSeconds: 0, stretchMode: 'off', endBeat: 1 }, samples)).toBeNull();
        });

        it('caps the last detected region at the finite buffer end', () => {
            transportStore.set({ ...defaultTransportState, tempo: 120 });
            const samples = new Float32Array(48_000);
            samples.fill(0.5, 0, 4_800);
            samples.fill(0.5, 43_200);
            const plan = preparePhysicalClip({ audioOffsetSeconds: 0, stretchMode: 'off', endBeat: 6 }, samples);
            expect(plan!.next.clips).toHaveLength(2);
            expect(plan!.next.clips[1]!.endBeat).toBeCloseTo(2, 10);
        });

        it('clips partial edge samples to the exact audible interval', () => {
            transportStore.set({ ...defaultTransportState, tempo: 120 });
            const samples = new Float32Array(100);
            samples.fill(0.5, 0, 1);
            samples.fill(0.5, 50, 60);
            const plan = preparePhysicalClip(
                { audioOffsetSeconds: 0.005, stretchMode: 'off', endBeat: 1.18 },
                samples,
                100
            );
            expect(plan!.next.clips).toHaveLength(2);
            expect(plan!.next.clips[0]).toMatchObject({ startBeat: 0, audioOffsetSeconds: 0.005 });
            expect(plan!.next.clips[0]!.endBeat).toBeCloseTo(0.01, 10);
            expect(plan!.next.clips[1]!.startBeat).toBeCloseTo(0.99, 10);
            expect(plan!.next.clips[1]!.endBeat).toBeCloseTo(1.18, 10);
        });

        it('scans the selected canonical head and reset occurrences rather than unwrapped later media', () => {
            transportStore.set({ ...defaultTransportState, tempo: 120 });
            const samples = new Float32Array(48_000);
            samples.fill(0.5, 4_800, 7_200);
            samples.fill(0.5, 28_800, 31_200);
            const plan = preparePhysicalClip(
                {
                    audioOffsetSeconds: 0.25,
                    audioLoopStartSeconds: 0,
                    audioLoopPassEntrySeconds: 0.5,
                    audioLoopPassOriginBeat: 0,
                    loopEnabled: true,
                    loopLength: 1,
                    loopOriginBeat: -0.5,
                    stretchMode: 'off',
                },
                samples
            );
            expect(plan!.next.clips).toHaveLength(5);
            const expected = [
                [0.7, 0.8, 0.1],
                [1.2, 1.3, 0.6],
                [1.7, 1.8, 0.1],
                [2.2, 2.3, 0.6],
                [2.7, 2.8, 0.1],
            ];
            for (const [index, child] of plan!.next.clips.entries()) {
                expect(child.startBeat).toBeCloseTo(expected[index]![0]!, 10);
                expect(child.endBeat).toBeCloseTo(expected[index]![1]!, 10);
                expect(child.audioOffsetSeconds).toBeCloseTo(expected[index]![2]!, 10);
                expect(child).toMatchObject({
                    loopLength: 1,
                    loopOriginBeat: -0.5,
                    audioLoopStartSeconds: 0,
                    audioLoopPassEntrySeconds: 0.5,
                    audioLoopPassOriginBeat: 0,
                });
            }
        });

        it('uses the runtime bound for an out-of-range enabled stretch ratio', () => {
            transportStore.set({ ...defaultTransportState, tempo: 120 });
            const samples = new Float32Array(96_000);
            samples.fill(0.5, 24_000, 28_800);
            samples.fill(0.5, 72_000, 76_800);
            preparePhysicalClip({ audioOffsetSeconds: 0, stretchRatio: 1_000, endBeat: 1 }, samples);
            const plan = prepareStripSilence({ clipId: 'clip-1', minDuration: 0 });
            expect(plan!.next.clips).toHaveLength(2);
            expect(plan!.next.clips[0]!.startBeat).toBeCloseTo(0.01, 10);
            expect(plan!.next.clips[1]!.startBeat).toBeCloseTo(0.03, 10);
        });

        it('refuses invalid present canonical fields before drawing segment identities', () => {
            transportStore.set({ ...defaultTransportState, tempo: 120 });
            const samples = new Float32Array(48_000);
            samples.fill(0.5, 0, 4_800);
            samples.fill(0.5, 24_000, 28_800);
            const uuid = vi.spyOn(crypto, 'randomUUID');
            expect(preparePhysicalClip({ audioOffsetSeconds: undefined }, samples)).toBeNull();
            expect(uuid).not.toHaveBeenCalled();
            uuid.mockRestore();
        });
    });

    it('returns null when every silence gap is below minSilenceBeats (all regions merge into one)', () => {
        const clip = ClipDummy.create({ id: 'clip-1', audioBufferId: 'buf-1', startBeat: 0, endBeat: 10 });
        const channelData = new Float32Array(100);
        channelData.fill(0.5, 0, 20);
        channelData.fill(0.5, 22, 42);
        channelData.fill(0.5, 45, 65);
        mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));
        mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(channelData));

        expect(prepareStripSilence({ clipId: 'clip-1' })).toBeNull();
    });

    it('rejects an ineligible owner before buffer scanning or UUID allocation', () => {
        const clip = ClipDummy.create({ id: 'clip-1', audioBufferId: 'buf-1' });
        mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));
        mocks.resolveEligibleClipWriteTarget.mockReturnValue({ status: 'ineligible' });
        const randomUuid = vi.spyOn(crypto, 'randomUUID');

        expect(prepareStripSilence({ clipId: 'clip-1' })).toBeNull();
        expect(mocks.getCachedAudioBuffer).not.toHaveBeenCalled();
        expect(randomUuid).not.toHaveBeenCalled();
    });

    it('derives the peak-detection window from the buffer sample rate, not a fixed sample count (regression #2108)', () => {
        // At sampleRate 100 the window is floor(100 * 0.01) = 1 sample, so two
        // narrow blips 45 samples apart must register as two regions. A
        // window hardcoded to the buffer's own length (100) would run only
        // one peak-detection pass over the whole buffer and see one region.
        const clip = ClipDummy.create({ id: 'clip-1', audioBufferId: 'buf-1', startBeat: 0, endBeat: 10 });
        const channelData = new Float32Array(100);
        channelData.fill(0.5, 0, 5);
        channelData.fill(0.5, 50, 55);
        mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));
        mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(channelData));

        const plan = prepareStripSilence({ clipId: 'clip-1', minDuration: 0 });

        expect(plan).not.toBeNull();
        expect(plan!.next.clips).toHaveLength(2);
    });

    describe('a start-trimmed clip (audioOffsetBeats > 0)', () => {
        // Buffer: 200 samples @ 100 Hz = 20 buffer beats at 10 samples/beat.
        // Clip [16, 26] with audioOffsetBeats 3 plays buffer beats [3, 13) —
        // samples [30, 130). Sound sits at buffer beats [0,2) (BEFORE the
        // played window: the clip never reaches it), [4,6) and [10,13).
        function trimmedClipChannelData(): Float32Array<ArrayBuffer> {
            const channelData = new Float32Array(20 * SAMPLES_PER_BEAT);
            channelData.fill(0.5, 0 * SAMPLES_PER_BEAT, 2 * SAMPLES_PER_BEAT);
            channelData.fill(0.5, 4 * SAMPLES_PER_BEAT, 6 * SAMPLES_PER_BEAT);
            channelData.fill(0.5, 10 * SAMPLES_PER_BEAT, 13 * SAMPLES_PER_BEAT);
            return channelData;
        }

        function createTrimmedClip(): Clip {
            return ClipDummy.create({
                id: 'clip-1',
                audioBufferId: 'buf-1',
                startBeat: 16,
                endBeat: 26,
                audioOffsetBeats: 3,
            });
        }

        it('scans only the played window and keeps each segment on the audio it already played (regression #2108)', () => {
            mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([createTrimmedClip()])));
            mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(trimmedClipChannelData()));

            const plan = prepareStripSilence({ clipId: 'clip-1' });

            expect(plan).not.toBeNull();
            // Sound at buffer beats [4,6) played at timeline [17,19); sound at
            // [10,13) played at [23,26). Each segment must sit exactly there
            // AND read from exactly that buffer beat — audible-playback
            // equivalence. Scanning the whole buffer instead would have found
            // a third region at buffer beats [0,2) that the clip never plays.
            expect(plan!.next.clips).toEqual([
                expect.objectContaining({ startBeat: 17, endBeat: 19, audioOffsetBeats: 4 }),
                expect.objectContaining({ startBeat: 23, endBeat: 26, audioOffsetBeats: 10 }),
            ]);
        });

        it('re-keys a clip-scoped automation lane to the LATER segment that contains its points, verbatim (regression #2108)', () => {
            mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([createTrimmedClip()])));
            mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(trimmedClipChannelData()));
            // Absolute beat 24 lives inside the SECOND segment [23, 26]. A
            // first-segment-only migration retires it; a rebasing one moves it
            // off the audio it was drawn against.
            mocks.getAutomationLanes.mockReturnValue([
                {
                    id: 'lane-a',
                    trackId: 'track-1',
                    clipId: 'clip-1',
                    parameterId: 'gain',
                    parameterName: 'Gain',
                    points: [{ id: 'point-a', beat: 24, value: 0.5, curve: 'linear', tension: 0 }],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0,
                    maxValue: 1,
                },
            ]);

            const plan = prepareStripSilence({ clipId: 'clip-1' });

            expect(plan).not.toBeNull();
            const [, second] = plan!.next.clips;
            expect(plan!.next.clipAutomationLanes).toEqual([
                expect.objectContaining({
                    clipId: second!.id,
                    parameterId: 'gain',
                    points: [{ id: 'point-a', beat: 24, value: 0.5, curve: 'linear', tension: 0 }],
                }),
            ]);
            expect(plan!.next.clipAutomationLanes[0]!.id).not.toBe('lane-a');
        });

        it('keeps warp markers on source-content transients instead of shifting them by segment start (regression #2866)', () => {
            mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([createTrimmedClip()])));
            mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(trimmedClipChannelData()));
            // detectTransientsForClip writes beat from the decoded buffer with
            // no clip audioOffsetBeats. These sit on the two audible regions
            // at buffer beats 4 and 10.
            const markersOnTransients = [
                { id: 'transient-4', originalBeat: 4, warpedBeat: 4 },
                { id: 'transient-10', originalBeat: 10, warpedBeat: 10 },
            ];
            setWarpState('clip-1', {
                enabled: true,
                markers: markersOnTransients,
                stretchMode: 'wsola',
                originalTempo: 120,
            });

            const plan = prepareStripSilence({ clipId: 'clip-1' });

            expect(plan).not.toBeNull();
            // First segment shift would be 1 (startBeat 17), second 7 (startBeat 23).
            expect(plan!.next.clips).toEqual([
                expect.objectContaining({ startBeat: 17, endBeat: 19, audioOffsetBeats: 4 }),
                expect.objectContaining({ startBeat: 23, endBeat: 26, audioOffsetBeats: 10 }),
            ]);
            const segmentSatellites = plan!.next.clipSatellites.filter((entry) => entry.clipId !== 'clip-1');
            expect(segmentSatellites).toHaveLength(2);
            for (const entry of segmentSatellites) {
                expect(entry.warpState?.markers).toEqual(markersOnTransients);
            }
        });

        it('returns null when the clip starts past the end of its buffer', () => {
            const clip = ClipDummy.create({
                id: 'clip-1',
                audioBufferId: 'buf-1',
                startBeat: 0,
                endBeat: 10,
                audioOffsetBeats: 25,
            });
            mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));
            mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(trimmedClipChannelData()));

            expect(prepareStripSilence({ clipId: 'clip-1' })).toBeNull();
        });
    });

    describe('a time-stretched clip (regression #4787)', () => {
        // Playback consumes source at the stretch factor per timeline beat
        // (`consumedStretchFactor`, the law `audioWaveformSpan` draws with):
        // a 10-beat clip at ratio 2 plays 20 buffer beats — 200 samples at 10
        // samples per buffer beat. Sound detected at buffer beat B sounded at
        // timeline beat B / ratio, so each segment must sit exactly there and
        // read from exactly the buffer beats it was detected in.
        function stretchedClipChannelData(): Float32Array<ArrayBuffer> {
            const channelData = new Float32Array(20 * SAMPLES_PER_BEAT);
            channelData.fill(0.5, 1 * SAMPLES_PER_BEAT, 2 * SAMPLES_PER_BEAT);
            channelData.fill(0.5, 4 * SAMPLES_PER_BEAT, 6 * SAMPLES_PER_BEAT);
            channelData.fill(0.5, 12 * SAMPLES_PER_BEAT, 14 * SAMPLES_PER_BEAT);
            return channelData;
        }

        it('scans the full consumed span and lands each segment where its audio played (stretch on, ratio 2)', () => {
            const clip = ClipDummy.create({
                id: 'clip-1',
                audioBufferId: 'buf-1',
                startBeat: 0,
                endBeat: 10,
                stretchMode: 'timestretch',
                stretchRatio: 2,
            });
            mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));
            mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(stretchedClipChannelData()));

            const plan = prepareStripSilence({ clipId: 'clip-1' });

            expect(plan).not.toBeNull();
            // Sound at buffer beats [1,2), [4,6) and [12,14) played at
            // timeline [0.5,1), [2,3) and [6,7). A window that divides by the
            // ratio instead scans only buffer beats [0,5) and never finds the
            // third region; a mapping that multiplies by the ratio lands a
            // segment four times its distance from the clip start.
            expect(plan!.next.clips).toEqual([
                expect.objectContaining({ startBeat: 0.5, endBeat: 1, audioOffsetBeats: 1 }),
                expect.objectContaining({ startBeat: 2, endBeat: 3, audioOffsetBeats: 4 }),
                expect.objectContaining({ startBeat: 6, endBeat: 7, audioOffsetBeats: 12 }),
            ]);
        });

        it('merges a silence gap by its timeline-beat length, not its buffer-beat length', () => {
            // Gap of 8 buffer beats-samples = 0.4 timeline beats at ratio 2
            // (0.1 buffer beats per sample / 2), below the default 0.5
            // minDuration, so both regions must merge into one and the plan is
            // null. A beats-per-sample that multiplied by the ratio instead
            // would read the same gap as 1.6 timeline beats and split it.
            const clip = ClipDummy.create({
                id: 'clip-1',
                audioBufferId: 'buf-1',
                startBeat: 0,
                endBeat: 10,
                stretchMode: 'timestretch',
                stretchRatio: 2,
            });
            const channelData = new Float32Array(20 * SAMPLES_PER_BEAT);
            channelData.fill(0.5, 1 * SAMPLES_PER_BEAT, 2 * SAMPLES_PER_BEAT);
            channelData.fill(0.5, 2.8 * SAMPLES_PER_BEAT, 3.8 * SAMPLES_PER_BEAT);
            mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));
            mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(channelData));

            expect(prepareStripSilence({ clipId: 'clip-1' })).toBeNull();
        });

        it('ignores the stored ratio while stretch is off', () => {
            const clip = ClipDummy.create({
                id: 'clip-1',
                audioBufferId: 'buf-1',
                startBeat: 0,
                endBeat: 10,
                stretchMode: 'off',
                stretchRatio: 2,
            });
            const channelData = new Float32Array(10 * SAMPLES_PER_BEAT);
            channelData.fill(0.5, 1 * SAMPLES_PER_BEAT, 2 * SAMPLES_PER_BEAT);
            channelData.fill(0.5, 3 * SAMPLES_PER_BEAT, 4.5 * SAMPLES_PER_BEAT);
            mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));
            mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(channelData));

            const plan = prepareStripSilence({ clipId: 'clip-1' });

            expect(plan).not.toBeNull();
            // Every runtime plays an off clip at 1x regardless of the stored
            // ratio, so the segments sit where a ratio-1 clip played the
            // sound: timeline [1,2) and [3,4.5).
            expect(plan!.next.clips).toEqual([
                expect.objectContaining({ startBeat: 1, endBeat: 2, audioOffsetBeats: 1 }),
                expect.objectContaining({ startBeat: 3, endBeat: 4.5, audioOffsetBeats: 3 }),
            ]);
        });
    });

    describe('a looped stretched clip', () => {
        // Four timeline beats at rate 2 consume source beats [0,8), then
        // playback resets at timeline beats 4 and 8. The old linear scan
        // incorrectly detected the following inaudible source islands.
        function loopedStretchedChannelData(): Float32Array<ArrayBuffer> {
            const channelData = new Float32Array(20 * SAMPLES_PER_BEAT);
            channelData.fill(0.5, 10 * SAMPLES_PER_BEAT, 11 * SAMPLES_PER_BEAT);
            channelData.fill(0.5, 14 * SAMPLES_PER_BEAT, 16 * SAMPLES_PER_BEAT);
            return channelData;
        }

        function createLoopedStretchedClip(): Clip {
            return ClipDummy.create({
                id: 'clip-1',
                audioBufferId: 'buf-1',
                startBeat: 0,
                endBeat: 10,
                stretchMode: 'repitch',
                stretchRatio: 2,
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 0,
            });
        }

        it('ignores the exact formerly accepted islands outside every played source pass', () => {
            mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([createLoopedStretchedClip()])));
            mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(loopedStretchedChannelData()));

            expect(prepareStripSilence({ clipId: 'clip-1' })).toBeNull();
        });

        function audibleLoopChannelData(): Float32Array<ArrayBuffer> {
            const samples = new Float32Array(20 * SAMPLES_PER_BEAT);
            samples.fill(0.5, 10, 20);
            samples.fill(0.5, 50, 60);
            return samples;
        }

        it('detects every audible repeat and captures child entries on the original reset grid', () => {
            mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([createLoopedStretchedClip()])));
            mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(audibleLoopChannelData()));
            const plan = prepareStripSilence({ clipId: 'clip-1' });
            expect(plan!.next.clips).toHaveLength(5);
            const expected = [
                [0.5, 1, 0.1],
                [2.5, 3, 0.5],
                [4.5, 5, 0.1],
                [6.5, 7, 0.5],
                [8.5, 9, 0.1],
            ];
            for (const [index, child] of plan!.next.clips.entries()) {
                expect(child.startBeat).toBeCloseTo(expected[index]![0]!, 10);
                expect(child.endBeat).toBeCloseTo(expected[index]![1]!, 10);
                expect(child.audioOffsetSeconds).toBeCloseTo(expected[index]![2]!, 10);
                expect(child).toMatchObject({
                    loopLength: 4,
                    loopOriginBeat: 0,
                    audioLoopStartSeconds: 0,
                    audioLoopPassEntrySeconds: 0,
                    audioLoopPassOriginBeat: 0,
                });
            }
        });

        it('keeps continuously sounding loop seams together even when the minimum silence is zero', () => {
            mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([createLoopedStretchedClip()])));
            mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(new Float32Array(200).fill(0.5)));
            expect(prepareStripSilence({ clipId: 'clip-1', minDuration: 0 })).toBeNull();
        });

        it('keeps the anchor key absent for an unanchored source', () => {
            const clip = createLoopedStretchedClip();
            delete (clip as { loopOriginBeat?: number }).loopOriginBeat;
            mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));
            mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(audibleLoopChannelData()));

            const plan = prepareStripSilence({ clipId: 'clip-1' });

            expect(plan).not.toBeNull();
            expect(plan!.next.clips).toHaveLength(5);
            for (const segment of plan!.next.clips) {
                expect(Object.hasOwn(segment, 'loopOriginBeat')).toBe(false);
            }
        });
    });

    describe('a pre-rolled clip (audioOffsetBeats < 0)', () => {
        // The scheduler and `computeAudioWaveformDrawSpan` agree: a negative
        // offset is a silent pre-roll costing `max(0, -audioOffsetBeats) /
        // ratio` timeline beats, so a 10-beat off clip offset -4 plays buffer
        // beats [0, 6) — material past buffer beat 6 is never heard.
        function preRolledClipChannelData(): Float32Array<ArrayBuffer> {
            const channelData = new Float32Array(20 * SAMPLES_PER_BEAT);
            channelData.fill(0.5, 1 * SAMPLES_PER_BEAT, 2 * SAMPLES_PER_BEAT);
            channelData.fill(0.5, 8 * SAMPLES_PER_BEAT, 9.5 * SAMPLES_PER_BEAT);
            return channelData;
        }

        it('scans only the audible span a negative offset leaves, never past the clip end', () => {
            const clip = ClipDummy.create({
                id: 'clip-1',
                audioBufferId: 'buf-1',
                startBeat: 0,
                endBeat: 10,
                stretchMode: 'off',
                audioOffsetBeats: -4,
            });
            mocks.getTrackState.mockReturnValue(createTrackState(createTrackWithClips([clip])));
            mocks.getCachedAudioBuffer.mockReturnValue(createTestAudioBuffer(preRolledClipChannelData()));

            const plan = prepareStripSilence({ clipId: 'clip-1' });

            // Buffer beats [0, 6) hold one audible region ([1, 2)); the sound
            // at [8, 9.5) sits past the audible span and must produce no
            // segment — an unbounded window splits it into a phantom clip at
            // timeline [12, 13.5), past the clip's endBeat 10.
            expect(plan).toBeNull();
        });
    });
});
