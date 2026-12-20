import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { defaultTransportState } from '#/modules/Transport/stores';

import { recordingPassTiming } from '../recordingPassTiming';
import { stopRecording } from '../stopRecording';

import type { TakeLaneStoreState, takeLaneStore } from '#/modules/Arrangement/stores/takeLaneStore';
import type { TransportState } from '#/modules/Transport/stores';
import type { TrackState, getTrackState } from '../../../repositories/track/getTrackState';
import type { setTrackState } from '../../../repositories/track/setTrackState';

const mocks = vi.hoisted(
    (): {
        getTrackState: Mock<typeof getTrackState>;
        setTrackState: Mock<typeof setTrackState>;
        transportStoreValue: TransportState | null;
        takeLaneStoreValue: { value: TakeLaneStoreState | null };
        takeLaneStoreSet: Mock<typeof takeLaneStore.set>;
        activeRecordingRef: { current: string[]; overdubTargets: unknown[] };
        commitRecording: Mock<(clip: unknown) => Promise<void>>;
    } => ({
        getTrackState: vi.fn<typeof import('../../../repositories/track/getTrackState').getTrackState>(),
        setTrackState: vi.fn<typeof import('../../../repositories/track/setTrackState').setTrackState>(),
        transportStoreValue: null,
        takeLaneStoreValue: { value: { lanes: [] } },
        takeLaneStoreSet: vi.fn<typeof import('#/modules/Arrangement/stores/takeLaneStore').takeLaneStore.set>(),
        activeRecordingRef: { current: ['c1'], overdubTargets: [] },
        commitRecording: vi.fn<(clip: unknown) => Promise<void>>(() => Promise.resolve()),
    })
);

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

vi.mock('#/modules/Arrangement/stores/takeLaneStore', () => ({
    takeLaneStore: {
        get value() {
            return mocks.takeLaneStoreValue.value;
        },
        set: mocks.takeLaneStoreSet,
    },
}));

vi.mock('../../../stores/activeRecordingRef', () => ({
    activeRecordingRef: mocks.activeRecordingRef,
}));

vi.mock('../commitRecording', () => ({
    commitRecording: mocks.commitRecording,
}));

describe('stopRecording', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillAudioEngineToken();
        mocks.activeRecordingRef.current = ['c1'];
        mocks.activeRecordingRef.overdubTargets = [];
        recordingPassTiming.retire('c1');
    });

    it('updates clip endBeat and clears active recording ref', async () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [{ id: 'c1', type: 'audio', startBeat: 4, endBeat: 4 }],
                },
            ],
        } as unknown as TrackState);
        mocks.transportStoreValue = { ...defaultTransportState, playheadPosition: 8 };
        mocks.takeLaneStoreValue.value = null;
        recordingPassTiming.begin('c1', 4);

        await stopRecording();

        expect(mocks.activeRecordingRef.current).toHaveLength(0);
        expect(mocks.setTrackState).toHaveBeenCalledTimes(1);
        const newState = mocks.setTrackState.mock.calls[0]![0];
        expect(newState.tracks[0]!.clips[0]!.endBeat).toBe(8);
    });

    // Mid-playback the store's playheadPosition is still the beat playback
    // started at, which would close the take at (or before) its own start. The
    // caller names the end beat instead.
    it('closes clips and takes at an explicit beat, not the store playhead', async () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [{ id: 'c1', type: 'audio', startBeat: 4, endBeat: 4 }],
                },
            ],
        } as unknown as TrackState);
        mocks.transportStoreValue = { ...defaultTransportState, playheadPosition: 4 };
        mocks.takeLaneStoreValue.value = {
            lanes: [{ id: 'l1', takes: [{ clipId: 'c1', startBeat: 4, endBeat: 4 }] }],
        } as unknown as TakeLaneStoreState;
        recordingPassTiming.begin('c1', 4);

        await stopRecording(12);

        const trackState = mocks.setTrackState.mock.calls[0]![0];
        expect(trackState.tracks[0]!.clips[0]!.endBeat).toBe(12);
        const laneState = mocks.takeLaneStoreSet.mock.calls[0]![0] as TakeLaneStoreState;
        expect(laneState.lanes[0]!.takes[0]!.endBeat).toBe(12);
    });

    it('enforces minimum 1 beat for MIDI clips', async () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [{ clips: [{ id: 'c1', type: 'midi', startBeat: 4, endBeat: 4 }] }],
        } as unknown as TrackState);
        mocks.transportStoreValue = { ...defaultTransportState, playheadPosition: 4.1 };

        await stopRecording();

        const newState = mocks.setTrackState.mock.calls[0]![0];
        expect(newState.tracks[0]!.clips[0]!.endBeat).toBe(5); // 4 + 1
    });

    // A stop during the run-up, before the loop start, must leave the audio
    // clip and its take agreeing on the end: both honour the one-beat
    // minimum, so the take never names timeline the clip does not cover
    // (#4994). Loop [2, 6], record from beat 1, stop at 1.5.
    it('closes an audio clip stopped mid-run-up to the same end as its take', async () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [{ clips: [{ id: 'c1', type: 'audio', startBeat: 1, endBeat: 1 }] }],
        } as unknown as TrackState);
        mocks.transportStoreValue = { ...defaultTransportState, playheadPosition: 6 };
        mocks.takeLaneStoreValue.value = {
            lanes: [{ id: 'l1', takes: [{ clipId: 'c1', startBeat: 1, endBeat: 1 }] }],
        } as unknown as TakeLaneStoreState;
        recordingPassTiming.begin('c1', 1);

        await stopRecording(1.5);

        const trackState = mocks.setTrackState.mock.calls[0]![0];
        const clipEnd = trackState.tracks[0]!.clips[0]!.endBeat;
        const laneState = mocks.takeLaneStoreSet.mock.calls[0]![0] as TakeLaneStoreState;
        const takeEnd = laneState.lanes[0]!.takes[0]!.endBeat;
        expect(clipEnd).toBe(2); // startBeat 1 + the one-beat minimum, past the 1.5 stop
        expect(takeEnd).toBe(clipEnd);
    });

    it('updates take lanes', async () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 't1', clips: [{ id: 'c1', type: 'audio', startBeat: 0, endBeat: 0 }] }],
        } as unknown as TrackState);
        mocks.transportStoreValue = { ...defaultTransportState, playheadPosition: 10 };
        mocks.takeLaneStoreValue.value = {
            lanes: [{ id: 'l1', trackId: 't1', takes: [{ clipId: 'c1', startBeat: 0, endBeat: 0 }] }],
        } as unknown as TakeLaneStoreState;
        recordingPassTiming.begin('c1', 0);

        await stopRecording();

        expect(mocks.takeLaneStoreSet).toHaveBeenCalled();
        const newState = mocks.takeLaneStoreSet.mock.calls[0]![0];
        if (!newState) {
            throw new Error('expected takeLaneStore.set to receive a state');
        }
        expect(newState.lanes[0]!.takes[0]!.endBeat).toBe(10);
    });

    it('returns immediately when no clips are actively recording', async () => {
        mocks.activeRecordingRef.current = [];
        mocks.getTrackState.mockReturnValue({ tracks: [{ clips: [] }] } as unknown as TrackState);
        mocks.transportStoreValue = { ...defaultTransportState, playheadPosition: 8 };

        await stopRecording();

        expect(mocks.setTrackState).not.toHaveBeenCalled();
        expect(mocks.takeLaneStoreSet).not.toHaveBeenCalled();
    });

    it('returns without writing when the transport store has no state', async () => {
        mocks.getTrackState.mockReturnValue({ tracks: [{ clips: [] }] } as unknown as TrackState);
        mocks.transportStoreValue = null;

        await stopRecording();

        expect(mocks.setTrackState).not.toHaveBeenCalled();
        expect(mocks.takeLaneStoreSet).not.toHaveBeenCalled();
    });

    it('leaves non-recording clips and takes untouched while finalising recording ones', async () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [
                {
                    clips: [
                        { id: 'c1', type: 'audio', startBeat: 0, endBeat: 0 },
                        { id: 'other', type: 'audio', startBeat: 0, endBeat: 2 },
                    ],
                },
            ],
        } as unknown as TrackState);
        mocks.transportStoreValue = { ...defaultTransportState, playheadPosition: 6 };
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'l1',
                    takes: [
                        { clipId: 'c1', startBeat: 0, endBeat: 0 },
                        { clipId: 'untouched', startBeat: 0, endBeat: 1 },
                    ],
                },
            ],
        } as unknown as TakeLaneStoreState;
        recordingPassTiming.begin('c1', 0);

        await stopRecording();

        const trackState = mocks.setTrackState.mock.calls[0]![0];
        // Recording clip is finalised; the sibling clip keeps its end beat.
        expect(trackState.tracks[0]!.clips[0]!.endBeat).toBe(6);
        expect(trackState.tracks[0]!.clips[1]!.endBeat).toBe(2);

        const laneState = mocks.takeLaneStoreSet.mock.calls[0]![0] as TakeLaneStoreState;
        // Recording take is finalised; the unrelated take is unchanged.
        expect(laneState.lanes[0]!.takes[0]!.endBeat).toBe(6);
        expect(laneState.lanes[0]!.takes[1]!.endBeat).toBe(1);
    });

    it('refuses audio finalisation without a current capture witness', async () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [{ id: 't1', clips: [{ id: 'c1', type: 'audio', startBeat: 0, endBeat: 0 }] }],
        } as unknown as TrackState);
        mocks.transportStoreValue = { ...defaultTransportState, playheadPosition: 6 };
        mocks.takeLaneStoreValue.value = {
            lanes: [{ id: 'l1', trackId: 't1', takes: [{ clipId: 'c1', startBeat: 0, endBeat: 0 }] }],
        } as unknown as TakeLaneStoreState;

        await stopRecording();

        expect(mocks.setTrackState).not.toHaveBeenCalled();
        expect(mocks.takeLaneStoreSet).not.toHaveBeenCalled();
    });
});
