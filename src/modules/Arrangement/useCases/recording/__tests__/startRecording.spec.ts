import { describe, it, expect, vi, beforeEach } from 'vitest';

import { recordingPassTiming } from '../recordingPassTiming';
import { startRecording } from '../startRecording';

const mocks = vi.hoisted(() => {
    const transportStoreValue: unknown = null;
    return {
        getTrackState: vi.fn(),
        setTrackState: vi.fn(),
        transportStoreValue,
        stageRecordingTake: vi.fn(),
        getTakeLaneForTrack: vi.fn(),
        activeRecordingRef: { current: [] as string[], overdubTargets: [] as unknown[] },
    };
});

vi.mock('../../../repositories/track/getTrackState', () => ({
    getTrackState: mocks.getTrackState,
}));

vi.mock('../../../repositories/track/setTrackState', () => ({
    setTrackState: mocks.setTrackState,
}));

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    transportStore: {
        get value() {
            return mocks.transportStoreValue;
        },
    },
}));

vi.mock('../stageRecordingTake', () => ({
    stageRecordingTake: mocks.stageRecordingTake,
}));

vi.mock('#/modules/Arrangement/useCases/comping/getTakeLaneForTrack', () => ({
    getTakeLaneForTrack: mocks.getTakeLaneForTrack,
}));

vi.mock('../../../stores/activeRecordingRef', () => ({
    activeRecordingRef: mocks.activeRecordingRef,
}));

describe('startRecording', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.activeRecordingRef.current = [];
    });

    it('stages an audio clip and its take without history entries', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [
                { id: 't1', armed: true, kind: 'audio', clips: [] },
                { id: 't2', armed: false, kind: 'midi', clips: [] },
            ],
        });
        mocks.transportStoreValue = { playheadPosition: 4 };
        mocks.getTakeLaneForTrack.mockReturnValue(null);

        const newClips = startRecording();

        expect(newClips).toHaveLength(1);
        const firstClip = newClips[0];
        if (!firstClip) {
            throw new Error('expected a recorded clip');
        }
        expect(firstClip).toMatchObject({
            trackId: 't1',
            startBeat: 4,
            type: 'audio',
        });

        // The audio take joins the clip the capture commits as one entry, so it
        // is staged rather than pushed as its own take-lane history.
        expect(mocks.stageRecordingTake).toHaveBeenCalledWith({
            trackId: 't1',
            clipId: firstClip.id,
            name: expect.any(String),
            startBeat: 4,
            endBeat: 4,
        });
        expect(mocks.setTrackState).toHaveBeenCalled();
        expect(mocks.activeRecordingRef.current).toContain(firstClip.id);
    });

    it('skips MIDI clip creation if overdubbing onto existing clip', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [
                { id: 't1', armed: true, kind: 'midi', clips: [{ id: 'c1', type: 'midi', startBeat: 0, endBeat: 10 }] },
            ],
        });
        mocks.transportStoreValue = {
            playheadPosition: 5,
            overdubEnabled: true,
        };

        const newClips = startRecording();

        expect(newClips).toHaveLength(0);
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('stages an armed midi track take without history entries too', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 't1', armed: true, kind: 'midi', clips: [] }],
        });
        mocks.transportStoreValue = { playheadPosition: 4 };
        mocks.getTakeLaneForTrack.mockReturnValue(null);

        const newClips = startRecording();

        expect(newClips).toHaveLength(1);
        expect(newClips[0]).toMatchObject({ trackId: 't1', type: 'midi' });
        // The MIDI take joins the clip `stopRecording` commits as one entry, so
        // it is staged rather than pushed as its own take-lane history.
        expect(mocks.stageRecordingTake).toHaveBeenCalledWith({
            trackId: 't1',
            clipId: newClips[0]!.id,
            name: 'Take 1',
            startBeat: 4,
            endBeat: 4,
            recordingPassIndex: 0,
        });
    });

    it('excludes an armed dormant VCA before clip, take, or store work', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'vca-1', armed: true, kind: 'vca', clips: [] }],
        });
        mocks.transportStoreValue = { playheadPosition: 4 };

        expect(startRecording()).toEqual([]);
        expect(mocks.getTakeLaneForTrack).not.toHaveBeenCalled();
        expect(mocks.stageRecordingTake).not.toHaveBeenCalled();
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('excludes a master track left armed by an earlier project before clip, take, or store work', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 'master', armed: true, kind: 'master', clips: [] }],
        });
        mocks.transportStoreValue = { playheadPosition: 4 };

        expect(startRecording()).toEqual([]);
        expect(mocks.stageRecordingTake).not.toHaveBeenCalled();
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('returns empty when the transport store has no state, even with armed tracks', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 't1', armed: true, kind: 'audio', clips: [] }],
        });
        mocks.transportStoreValue = null;

        expect(startRecording()).toEqual([]);
        expect(mocks.getTakeLaneForTrack).not.toHaveBeenCalled();
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    // The transport store's playheadPosition is written on discrete events only
    // (start/stop/pause/seek), so during playback it holds the beat playback
    // *started* at. Every caller that records from a moving transport therefore
    // has to name the beat, and that beat — not the store's — has to anchor the
    // clip and its take.
    it('anchors the clip and its take at an explicit beat, not the store playhead', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 't1', armed: true, kind: 'audio', clips: [] }],
        });
        mocks.transportStoreValue = { playheadPosition: 4 };
        mocks.getTakeLaneForTrack.mockReturnValue(null);

        const newClips = startRecording(16);

        const firstClip = newClips[0];
        if (!firstClip) {
            throw new Error('expected a recorded clip');
        }
        expect(firstClip).toMatchObject({ trackId: 't1', startBeat: 16, endBeat: 16 });
        expect(mocks.stageRecordingTake).toHaveBeenCalledWith({
            trackId: 't1',
            clipId: firstClip.id,
            name: expect.any(String),
            startBeat: 16,
            endBeat: 16,
        });
    });

    it('resolves the overdub intersection against the explicit beat', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [
                { id: 't1', armed: true, kind: 'midi', clips: [{ id: 'c1', type: 'midi', startBeat: 8, endBeat: 12 }] },
            ],
        });
        // The store playhead (0) sits outside the existing clip, so only the
        // explicit beat can put the recording inside it and merge the overdub.
        mocks.transportStoreValue = { playheadPosition: 0, overdubEnabled: true };

        expect(startRecording(9)).toHaveLength(0);
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('keeps native audio admission on its paired beat while MIDI retains the scheduling anchor', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [
                { id: 'audio', armed: true, kind: 'audio', clips: [] },
                { id: 'midi', armed: true, kind: 'midi', clips: [] },
            ],
        });
        mocks.transportStoreValue = { playheadPosition: 4, isPlaying: true, loopStart: 8 };
        mocks.getTakeLaneForTrack.mockReturnValue(null);

        const clips = startRecording(9.8, undefined, { beat: 10, contextSeconds: 51 });

        expect(clips).toHaveLength(2);
        expect(clips[0]).toMatchObject({ trackId: 'audio', startBeat: 10, endBeat: 10 });
        expect(clips[1]).toMatchObject({ trackId: 'midi', startBeat: 9.8, endBeat: 9.8 });
        expect(mocks.stageRecordingTake).toHaveBeenCalledWith({
            trackId: 'audio',
            clipId: clips[0]!.id,
            name: expect.any(String),
            startBeat: 10,
            endBeat: 10,
        });
        expect(mocks.stageRecordingTake).toHaveBeenCalledWith({
            trackId: 'midi',
            clipId: clips[1]!.id,
            name: expect.any(String),
            startBeat: 9.8,
            endBeat: 9.8,
            recordingPassIndex: 0,
        });
    });

    it('keeps explicit native-pending audio provisional without manufacturing a browser capture clock', () => {
        mocks.getTrackState.mockReturnValue({ tracks: [{ id: 'audio', armed: true, kind: 'audio', clips: [] }] });
        mocks.transportStoreValue = { playheadPosition: 4, isPlaying: true, loopStart: 8 };
        mocks.getTakeLaneForTrack.mockReturnValue(null);
        const [clip] = startRecording(9.8, undefined, null);
        const timing = recordingPassTiming.ownedTakes(clip!.id)!;
        expect(clip).toMatchObject({ startBeat: 9.8, endBeat: 9.8 });
        expect(timing.pendingNative).toBe(true);
        expect(timing.openPassContextSeconds).toBeNull();
        expect(timing.firstPassClock?.()).toBeNull();
        recordingPassTiming.observeEntry([clip!.id], 10.5, 51.25, true);
        expect(timing.openPassContextSeconds).toBeNull();
        recordingPassTiming.retire(clip!.id);
    });

    it('skips MIDI clip creation when overdubbing inside an active loop region', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    armed: true,
                    kind: 'midi',
                    // A midi clip that fits entirely inside the loop region.
                    clips: [{ id: 'c1', type: 'midi', startBeat: 2, endBeat: 4 }],
                },
            ],
        });
        // Playhead is inside the loop region [0,8] but outside the clip [2,4],
        // so no clip intersects the playhead directly — yet the loop-clip merge
        // path still suppresses a fresh clip because the loop hosts the take.
        mocks.transportStoreValue = {
            playheadPosition: 6,
            overdubEnabled: true,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        };

        expect(startRecording()).toHaveLength(0);
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('labels each new take from the existing take count of its own lane', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [
                { id: 't1', armed: true, kind: 'audio', clips: [] },
                { id: 't2', armed: true, kind: 'audio', clips: [] },
            ],
        });
        mocks.transportStoreValue = { playheadPosition: 4 };
        // Track one's lane already holds one take; track two records onto a
        // fresh lane. Only per-lane counting labels them "Take 2" and "Take 1"
        // in the same session — a shared counter or a swapped lane cannot.
        mocks.getTakeLaneForTrack.mockImplementation((trackId: string) => {
            if (trackId !== 't1') {
                return null;
            }
            return {
                id: 'lane-t1',
                trackId: 't1',
                takes: [
                    {
                        id: 'take-existing',
                        clipId: 'clip-existing',
                        name: 'Take 1',
                        startBeat: 0,
                        endBeat: 4,
                        selected: false,
                    },
                ],
                activeCompRegions: [],
            };
        });

        const newClips = startRecording();

        expect(newClips).toHaveLength(2);
        const [firstClip, secondClip] = newClips;
        if (!firstClip || !secondClip) {
            throw new Error('expected two recorded clips');
        }
        expect(mocks.stageRecordingTake).toHaveBeenCalledWith({
            trackId: 't1',
            clipId: firstClip.id,
            name: 'Take 2',
            startBeat: 4,
            endBeat: 4,
        });
        expect(mocks.stageRecordingTake).toHaveBeenCalledWith({
            trackId: 't2',
            clipId: secondClip.id,
            name: 'Take 1',
            startBeat: 4,
            endBeat: 4,
        });
    });

    it('numbers each new recording clip past the highest Recording N on its own track', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    armed: true,
                    kind: 'midi',
                    // Recording 2 was deleted; Verse Idea was renamed by the musician.
                    clips: [
                        { id: 'c1', name: 'Recording 1', type: 'midi' },
                        { id: 'c3', name: 'Recording 3', type: 'midi' },
                        { id: 'c4', name: 'Verse Idea', type: 'midi' },
                    ],
                },
                {
                    id: 't2',
                    armed: true,
                    kind: 'midi',
                    clips: [{ id: 'other', name: 'Recording 7', type: 'midi' }],
                },
            ],
        });
        mocks.transportStoreValue = { playheadPosition: 4, overdubEnabled: false, isLooping: false };
        mocks.getTakeLaneForTrack.mockReturnValue(null);

        const clips = startRecording(16);

        expect(clips.map((clip) => [clip.trackId, clip.name])).toEqual([
            ['t1', 'Recording 4'],
            ['t2', 'Recording 8'],
        ]);
    });
});
