import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { macroStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { createTake, createTakeLane } from '../../../models/TakeLane';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { addClip } from '../../clip/addClip';
import { resolveClipsWithComping } from '../../resolveComping';
import { flattenComp } from '../flattenComp';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

/** The spans the resolver hands playback for a track's clips. */
function resolvedSpans(): [number, number][] {
    const clip = trackStore.value?.tracks[0]?.clips[0];
    if (!clip) {
        throw new Error('expected a live clip on the track');
    }
    return resolveClipsWithComping('track-1', [clip]).map((fragment) => [fragment.startBeat, fragment.endBeat]);
}

describe('flatten lane restore and its comp regions', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('flatten lane region restore integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'track-1', clips: [] })],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        midiStore.set(defaultMidiStoreState);
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(defaultMidiStoreState);
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('does not put back a region whose take the replay had to drop', async () => {
        // The lane's take names a clip the project no longer holds, and its region
        // comps that take over the span the track's own clip will occupy.
        const orphanTake = createTake('clip-gone', 'Gone take', 0, 4);
        takeLaneStore.set({
            lanes: [
                {
                    ...createTakeLane('track-1'),
                    takes: [orphanTake],
                    activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: orphanTake.id }],
                },
            ],
        });
        flushAutomergeStorageWrites();

        // Flatten takes the lane-only route on a track with no clips, recording a lane
        // removal for undo.
        expect(flattenComp('track-1')).toBe(true);
        expect(takeLaneStore.value?.lanes).toEqual([]);

        // A projection gives the track its clip back before the lane is restored.
        addClip({ id: 'clip-live', trackId: 'track-1', startBeat: 0, endBeat: 4, name: 'Clip', type: 'audio' });
        flushAutomergeStorageWrites();

        await undo();

        const lane = takeLaneStore.value?.lanes[0];
        expect(lane?.takes).toEqual([]);
        // The take is gone from the replay, so its region must be gone with it: a
        // region naming a missing take advances the resolver's gap cursor over the
        // span and silences the track's own material there.
        expect(lane?.activeCompRegions).toEqual([]);
        expect(resolvedSpans()).toEqual([[0, 4]]);
    });

    it('undoes and redoes flattenComp on a loop-recorded MIDI comp across CRDT projection', async () => {
        const loopClip = ClipDummy.create({
            id: 'clip-midi-loop',
            trackId: 'track-1',
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
        });
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'track-1', kind: 'midi', clips: [loopClip] })],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        midiStore.set({
            ...defaultMidiStoreState,
            notesByClipId: {
                'clip-midi-loop': [
                    { id: 'n-p0', pitch: 60, startBeat: 1, duration: 1, velocity: 100, recordingPassIndex: 0 },
                    { id: 'n-p1', pitch: 67, startBeat: 1, duration: 1, velocity: 100, recordingPassIndex: 1 },
                ],
            },
        });
        const lane = {
            ...createTakeLane('track-1'),
            takes: [
                { ...createTake('clip-midi-loop', 'Pass 0', 0, 8), id: 'take-0', recordingPassIndex: 0 },
                { ...createTake('clip-midi-loop', 'Pass 1', 0, 8), id: 'take-1', recordingPassIndex: 1 },
            ],
            activeCompRegions: [
                { startBeat: 0, endBeat: 4, takeId: 'take-0' },
                { startBeat: 4, endBeat: 8, takeId: 'take-1' },
            ],
        };
        takeLaneStore.set({ lanes: [lane] });
        flushAutomergeStorageWrites();

        const originalClips = structuredClone(trackStore.value!.tracks[0]!.clips);
        const originalMidi = structuredClone(midiStore.value!);

        expect(flattenComp('track-1')).toBe(true);
        flushAutomergeStorageWrites();

        const flattenedClips = trackStore.value!.tracks[0]!.clips;
        expect(flattenedClips).toHaveLength(2);
        expect((midiStore.value!.notesByClipId[flattenedClips[0]!.id] ?? []).map((note) => note.pitch)).toEqual([60]);
        expect((midiStore.value!.notesByClipId[flattenedClips[1]!.id] ?? []).map((note) => note.pitch)).toEqual([67]);
        expect(takeLaneStore.value!.lanes).toEqual([]);

        // CRDT projection ran `normalize_clip`; undo must still match `plan.next.clips` and succeed.
        await undo();
        flushAutomergeStorageWrites();

        expect(trackStore.value!.tracks[0]!.clips).toEqual(originalClips);
        expect(midiStore.value).toEqual(originalMidi);
        expect(takeLaneStore.value!.lanes.map((candidate) => candidate.id)).toEqual([lane.id]);

        await redo();
        flushAutomergeStorageWrites();

        expect(trackStore.value!.tracks[0]!.clips.map((clip) => clip.id)).toEqual(
            flattenedClips.map((clip) => clip.id)
        );
        expect(takeLaneStore.value!.lanes).toEqual([]);
    });

    it('undoes and redoes flattenComp on a frozen midiTakeSource comp across CRDT projection', async () => {
        const rightClip = ClipDummy.create({
            id: 'clip-frozen-host',
            trackId: 'track-1',
            type: 'midi',
            startBeat: 4,
            endBeat: 8,
        });
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'track-1', kind: 'midi', clips: [rightClip] })],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        midiStore.set({
            ...defaultMidiStoreState,
            notesByClipId: {
                'clip-frozen-host': [{ id: 'host-note', pitch: 48, startBeat: 0.5, duration: 1, velocity: 90 }],
            },
        });
        const lane = {
            ...createTakeLane('track-1'),
            takes: [
                {
                    ...createTake('clip-frozen-host', 'Frozen Pass 1', 4, 8, 4),
                    id: 'take-frozen-1',
                    recordingPassIndex: 1,
                    midiSource: {
                        sourceClipId: 'clip-original',
                        rows: {
                            notes: {
                                present: true,
                                value: [
                                    {
                                        id: 'orig-p0',
                                        pitch: 60,
                                        startBeat: 8.5,
                                        duration: 1,
                                        velocity: 100,
                                        recordingPassIndex: 0,
                                    },
                                    {
                                        id: 'orig-p1',
                                        pitch: 69,
                                        startBeat: 8.5,
                                        duration: 1,
                                        velocity: 100,
                                        recordingPassIndex: 1,
                                    },
                                ],
                            },
                            controlChanges: {
                                present: true,
                                value: [{ id: 'orig-cc', controller: 64, value: 127, beat: 8.25, channel: 0 }],
                            },
                            pitchBends: {
                                present: true,
                                value: [{ id: 'orig-pb', value: 1024, beat: 8.5, channel: 0 }],
                            },
                        },
                        sourceEntryBeat: 4,
                        sourceEndBeat: 8,
                        phaseHeadBeat: 0,
                        passLengthBeats: 4,
                    },
                },
            ],
            activeCompRegions: [{ startBeat: 4, endBeat: 8, takeId: 'take-frozen-1' }],
        };
        takeLaneStore.set({ lanes: [lane] });
        flushAutomergeStorageWrites();

        const originalClips = structuredClone(trackStore.value!.tracks[0]!.clips);
        const originalMidi = structuredClone(midiStore.value!);

        expect(flattenComp('track-1')).toBe(true);
        flushAutomergeStorageWrites();

        const flattenedClips = trackStore.value!.tracks[0]!.clips;
        expect(flattenedClips).toHaveLength(1);
        expect(flattenedClips[0]).toMatchObject({ startBeat: 4, endBeat: 8, midiOffsetBeats: 8 });
        expect((midiStore.value!.notesByClipId[flattenedClips[0]!.id] ?? []).map((note) => note.pitch)).toEqual([69]);
        expect(midiStore.value!.ccByClipId[flattenedClips[0]!.id]).toMatchObject([
            { controller: 64, value: 127, beat: 8.25 },
        ]);
        expect(midiStore.value!.pitchBendByClipId[flattenedClips[0]!.id]).toMatchObject([{ value: 1024, beat: 8.5 }]);
        expect(takeLaneStore.value!.lanes).toEqual([]);

        await undo();
        flushAutomergeStorageWrites();

        expect(trackStore.value!.tracks[0]!.clips).toEqual(originalClips);
        expect(midiStore.value).toEqual(originalMidi);
        expect(takeLaneStore.value!.lanes.map((candidate) => candidate.id)).toEqual([lane.id]);

        await redo();
        flushAutomergeStorageWrites();

        expect(trackStore.value!.tracks[0]!.clips.map((clip) => clip.id)).toEqual([flattenedClips[0]!.id]);
        expect((midiStore.value!.notesByClipId[flattenedClips[0]!.id] ?? []).map((note) => note.pitch)).toEqual([69]);
        expect(takeLaneStore.value!.lanes).toEqual([]);
    });
});
