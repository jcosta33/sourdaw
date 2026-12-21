import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { logger } from '#/infra/logger/appLogger';
import { type AutomationLane, automationStore } from '#/modules/Automation/stores';
import { undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, redo, undo } from '#/modules/Command/useCases';
import {
    frozenMidiTakeRepeats,
    midiStore,
    projectFrozenMidiTakeWindow,
    selectMidiNotesForRecordingPass,
} from '#/modules/MIDI/stores';
import { projectClipControllerEvents, projectMidiClipPlayback } from '#/modules/MIDI/useCases';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { createTakeLane, type Take, type TakeLane } from '../../../models/TakeLane';
import { type Clip } from '../../../models/Track';
import { __resetGainEnvelopesForTest, setEnvelope } from '../../../stores/gainEnvelopeStore';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import * as clipGlueState from '../../clipEditing/restoreClipGlueState';
import { restoreClipGlueState } from '../../clipEditing/restoreClipGlueState';
import { readUndoHistoryAudioBufferIds } from '../../readUndoHistoryAudioBufferIds';
import { resolveClipsWithComping } from '../../resolveComping';
import { flattenComp } from '../flattenComp';

const notifyUserMock = vi.hoisted(() => vi.fn());

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: notifyUserMock }));

const TRACK_ID = 'track-1';
const EMPTY_MIDI = { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} };

function seedTrack(clips: readonly Clip[], kind: 'audio' | 'midi' = 'audio'): void {
    const track = TrackDummy.create({ id: TRACK_ID, kind, clips: [...clips] });
    trackStore.set({ tracks: [track], selectedTrackId: TRACK_ID, ghostClips: [] });
}

function seedLane(
    takes: readonly (Pick<Take, 'id' | 'clipId' | 'startBeat' | 'endBeat'> & Partial<Take>)[],
    activeCompRegions: readonly { startBeat: number; endBeat: number; takeId: string }[]
): TakeLane {
    const lane: TakeLane = {
        ...createTakeLane(TRACK_ID),
        takes: takes.map((take) => ({ selected: false, ...take, name: take.id })),
        activeCompRegions: [...activeCompRegions],
    };
    takeLaneStore.set({ lanes: [lane] });
    return lane;
}

/**
 * One lane for another track, placed ahead of `TRACK_ID`'s own lane, so the
 * index `flattenComp` captures is 1 and a restore that ignores it shows up in
 * the store's order rather than passing at index 0 by coincidence.
 */
function seedLeadingLane(lane: TakeLane): TakeLane {
    const leading = createTakeLane('track-0');
    takeLaneStore.set({ lanes: [leading, lane] });
    return leading;
}

/** One clip-scoped automation lane in the shape `readClipScopedAutomationLanes` reads. */
function clipAutomationLane(laneId: string, clipId: string): AutomationLane {
    return {
        id: laneId,
        trackId: TRACK_ID,
        clipId,
        parameterId: 'gain',
        parameterName: 'gain',
        points: [{ id: 'point-1', beat: 1, value: 0.5, curve: 'linear', tension: 0 }],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
    };
}

function liveClips(): Clip[] {
    return trackStore.value!.tracks[0]!.clips;
}

function laneIds(): string[] {
    return takeLaneStore.value!.lanes.map((lane) => lane.id);
}

function undoDepth(): number {
    return undoStore.value?.past.length ?? 0;
}

const warnSpy = vi.spyOn(logger, 'warn');

function warnings(): string[] {
    return warnSpy.mock.calls.map((call) => String(call[0]));
}

function projectedProgrammeNotes(): { pitch: number; startBeat: number; duration: number }[] {
    const midi = midiStore.value!;
    return resolveClipsWithComping(TRACK_ID, liveClips())
        .flatMap((fragment) => {
            if (fragment.midiTakeSource) {
                const source = fragment.midiTakeSource;
                return frozenMidiTakeRepeats(source, fragment, fragment.startBeat, fragment.endBeat).flatMap(
                    ({ absoluteOccurrenceIndex }) =>
                        projectFrozenMidiTakeWindow({
                            source,
                            fragment,
                            recordingPassIndex: fragment.midiTakeRecordingPassIndex,
                            absoluteOccurrenceIndex,
                            fromBeat: fragment.startBeat,
                            toBeat: fragment.endBeat,
                        })?.notes.map(({ pitch, startBeat, duration }) => ({ pitch, startBeat, duration })) ?? []
                );
            }
            const passNotes = selectMidiNotesForRecordingPass(
                midi.notesByClipId[fragment.id] ?? [],
                fragment.midiTakeRecordingPassIndex
            );
            return projectMidiClipPlayback({
                notes: passNotes,
                controlChanges: midi.ccByClipId[fragment.id] ?? [],
                clip: fragment,
            }).notes.map(({ pitch, startBeat, duration }) => ({ pitch, startBeat, duration }));
        })
        .toSorted((left, right) => left.startBeat - right.startBeat || left.pitch - right.pitch);
}

describe('flattenComp', () => {
    it('materializes audible base-gap tiles before retiring a lane with no selections or takes', () => {
        const clip = ClipDummy.create({
            id: 'source',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 12,
            audioBufferId: 'buffer',
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
            audioOffsetSeconds: 0,
            audioLoopStartSeconds: 0,
            audioLoopPassEntrySeconds: 0,
            audioLoopPassOriginBeat: 0,
            stretchMode: 'timestretch',
            stretchRatio: 2,
        });
        seedTrack([clip]);
        const lane = {
            ...createTakeLane(TRACK_ID),
            baseGapAudioSources: [
                {
                    clipId: clip.id,
                    startBeat: 1,
                    endBeat: 11,
                    audioSource: {
                        startBeat: 1,
                        audioOffsetSeconds: 0.5,
                        audioLoopStartSeconds: 0,
                        audioLoopPassEntrySeconds: 0.5,
                        audioLoopPassOriginBeat: 1,
                        loopOriginBeat: 0,
                        loopLength: 4,
                    },
                },
            ],
        };
        takeLaneStore.set({ lanes: [lane] });
        const sourceWindows = () =>
            resolveClipsWithComping(TRACK_ID, liveClips()).map((part) => ({
                startBeat: part.startBeat,
                endBeat: part.endBeat,
                audioOffsetSeconds: part.audioOffsetSeconds,
                audioLoopStartSeconds: part.audioLoopStartSeconds,
                audioLoopPassEntrySeconds: part.audioLoopPassEntrySeconds,
                audioLoopPassOriginBeat: part.audioLoopPassOriginBeat,
                loopOriginBeat: part.loopOriginBeat,
                loopLength: part.loopLength,
            }));
        const before = sourceWindows();
        expect(before).toHaveLength(3);
        expect(flattenComp(TRACK_ID)).toBe(true);
        expect(liveClips()).toHaveLength(3);
        expect(sourceWindows()).toEqual(before);
        expect(laneIds()).toEqual([]);
    });

    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        vi.clearAllMocks();
        vi.spyOn(clipGlueState, 'restoreClipGlueState');
        clearUndoHistory();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(EMPTY_MIDI);
        automationStore.set({ lanes: [] });
        __resetGainEnvelopesForTest();
    });

    afterEach(() => {
        clearUndoHistory();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(EMPTY_MIDI);
        automationStore.set({ lanes: [] });
        __resetGainEnvelopesForTest();
    });

    it('leaves only the selected take’s material on the track', () => {
        // Two stacked recordings of the same bar; the comp selects the second
        // one over the whole span. Removing the lane alone left both clips on
        // the track, so the flattened track played take A and take B at once
        // (#3795).
        const takeAClip = ClipDummy.create({
            id: 'clip-a',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'buf-a',
        });
        const takeBClip = ClipDummy.create({
            id: 'clip-b',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'buf-b',
        });
        seedTrack([takeAClip, takeBClip]);
        seedLane(
            [
                { id: 'take-a', clipId: 'clip-a', startBeat: 0, endBeat: 8 },
                { id: 'take-b', clipId: 'clip-b', startBeat: 0, endBeat: 8 },
            ],
            [{ startBeat: 0, endBeat: 8, takeId: 'take-b' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);

        expect(liveClips()).toHaveLength(1);
        expect(liveClips()[0]).toMatchObject({ audioBufferId: 'buf-b', startBeat: 0, endBeat: 8 });
        expect(liveClips()[0]!.audioOffsetBeats).toBeUndefined();
        expect(liveClips().some((clip) => clip.audioBufferId === 'buf-a')).toBe(false);
        // Fresh identity: the fragment is a new clip, not a re-used take id.
        expect(liveClips()[0]!.id).not.toBe('clip-b');
        expect(laneIds()).toEqual([]);

        // The programme the schedulers now see with no lane in the store is
        // the programme the comp played — which is the whole point of
        // flattening. (The offline/native mirror resolves the same fragment
        // set; its own spec pins that.)
        const programme = resolveClipsWithComping(TRACK_ID, liveClips());
        expect(programme.map((clip) => [clip.audioBufferId, clip.startBeat, clip.endBeat])).toEqual([['buf-b', 0, 8]]);
    });

    it('keeps the unheard take’s buffer reachable from history so undo can restore it (#6003)', () => {
        // Take A is not in the comp, so after the flatten no clip references
        // buf-a; only the entry's undo can bring it back, and the audio cache
        // reads residency from what history declares.
        seedTrack([
            ClipDummy.create({ id: 'clip-a', trackId: TRACK_ID, startBeat: 0, endBeat: 8, audioBufferId: 'buf-a' }),
            ClipDummy.create({ id: 'clip-b', trackId: TRACK_ID, startBeat: 0, endBeat: 8, audioBufferId: 'buf-b' }),
        ]);
        seedLane(
            [
                { id: 'take-a', clipId: 'clip-a', startBeat: 0, endBeat: 8 },
                { id: 'take-b', clipId: 'clip-b', startBeat: 0, endBeat: 8 },
            ],
            [{ startBeat: 0, endBeat: 8, takeId: 'take-b' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);

        expect(liveClips().some((clip) => clip.audioBufferId === 'buf-a')).toBe(false);
        expect(readUndoHistoryAudioBufferIds()).toEqual(new Set(['buf-a', 'buf-b']));
    });

    it('gives every fragment the media-entry offset its own position demands', () => {
        // One slipped recording with a comp region in the middle: the three
        // fragments the resolver plays enter the buffer 0.5, 2.5 and 4.5 beats
        // in. Materialising them with the clip's original 0.5 would replay the
        // same half-second three times.
        const sourceClip = ClipDummy.create({
            id: 'clip-a',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'buf-a',
            audioOffsetBeats: 0.5,
        });
        seedTrack([sourceClip]);
        seedLane(
            [{ id: 'take-a', clipId: 'clip-a', startBeat: 0, endBeat: 8, sourceOffsetSeconds: 0 }],
            [{ startBeat: 2, endBeat: 4, takeId: 'take-a' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);

        expect(liveClips().map((clip) => [clip.startBeat, clip.endBeat, clip.audioOffsetBeats])).toEqual([
            [0, 2, 0.5],
            [2, 4, 2.5],
            [4, 8, 4.5],
        ]);
        expect(new Set(liveClips().map((clip) => clip.id)).size).toBe(3);
        expect(liveClips().every((clip) => clip.audioBufferId === 'buf-a')).toBe(true);

        // What reaches the store is a `Clip`, not a resolver row: the resolver's
        // own region vocabulary is not part of the clip shape, and a clip
        // carrying it would be persisted, projected and diffed with fields no
        // consumer reads.
        for (const key of ['regionStartBeat', 'regionEndBeat', 'sourceStartBeat']) {
            expect(liveClips().filter((clip) => Object.hasOwn(clip, key))).toEqual([]);
        }
        const sourceKeys = Object.keys(sourceClip);
        const canonicalKeys = [
            'audioOffsetSeconds',
            'audioUnwrappedOffsetSeconds',
            'audioLoopStartSeconds',
            'audioLoopPassEntrySeconds',
            'audioLoopPassOriginBeat',
            'loopOriginBeat',
        ];
        expect(liveClips()[1]).toMatchObject({
            audioOffsetSeconds: 1.25,
            audioUnwrappedOffsetSeconds: 1.25,
            audioLoopStartSeconds: 1.25,
            audioLoopPassEntrySeconds: 1.25,
            audioLoopPassOriginBeat: 2,
            loopOriginBeat: 2,
        });
        for (const [index, fragment] of liveClips().entries()) {
            expect(new Set(Object.keys(fragment))).toEqual(
                new Set(index === 1 ? [...sourceKeys, ...canonicalKeys] : sourceKeys)
            );
        }
    });

    it('copies each MIDI fragment’s notes under its own id and folds its offset', () => {
        seedTrack(
            [
                ClipDummy.create({ id: 'clip-a', trackId: TRACK_ID, type: 'midi', startBeat: 0, endBeat: 8 }),
                ClipDummy.create({
                    id: 'clip-b',
                    trackId: TRACK_ID,
                    type: 'midi',
                    startBeat: 0,
                    endBeat: 8,
                    midiOffsetBeats: 1,
                }),
            ],
            'midi'
        );
        midiStore.set({
            notesByClipId: {
                'clip-a': [{ id: 'note-a', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
                'clip-b': [{ id: 'note-b', pitch: 64, startBeat: 3, duration: 1, velocity: 90 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        seedLane(
            [
                { id: 'take-a', clipId: 'clip-a', startBeat: 0, endBeat: 8 },
                { id: 'take-b', clipId: 'clip-b', startBeat: 0, endBeat: 8 },
            ],
            [{ startBeat: 2, endBeat: 4, takeId: 'take-b' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);

        const regionFragment = liveClips().find((clip) => clip.startBeat === 2)!;
        expect(regionFragment.endBeat).toBe(4);
        // The region starts two beats into the clip, so its notes must be read
        // two beats further into the clip's own frame.
        expect(regionFragment.midiOffsetBeats).toBe(3);
        expect(midiStore.value!.notesByClipId[regionFragment.id]).toMatchObject([
            { pitch: 64, startBeat: 3, duration: 1, velocity: 90 },
        ]);
        // A copy under a new identity: sharing the row id would make one edit
        // reach every fragment cut from the same take.
        expect(midiStore.value!.notesByClipId[regionFragment.id]![0]!.id).not.toBe('note-b');
        // The retired clip ids keep nothing behind.
        expect(Object.hasOwn(midiStore.value!.notesByClipId, 'clip-a')).toBe(false);
        expect(Object.hasOwn(midiStore.value!.notesByClipId, 'clip-b')).toBe(false);
        // The whole materialised programme: both takes still show through
        // outside the region, each fragment carrying its own folded offset and
        // its own copy of its take's notes.
        expect(
            liveClips().map((clip) => [
                clip.startBeat,
                clip.endBeat,
                clip.midiOffsetBeats,
                (midiStore.value!.notesByClipId[clip.id] ?? []).map((note) => note.pitch),
            ])
        ).toEqual([
            [0, 2, undefined, [60]],
            [0, 2, 1, [64]],
            [2, 4, 3, [64]],
            [4, 8, 4, [60]],
            [4, 8, 5, [64]],
        ]);
    });

    it('restores the clips, the MIDI rows and the lane under one undo entry', async () => {
        const takeAClip = ClipDummy.create({
            id: 'clip-a',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
        });
        const takeBClip = ClipDummy.create({
            id: 'clip-b',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
        });
        seedTrack([takeAClip, takeBClip], 'midi');
        midiStore.set({
            notesByClipId: {
                'clip-a': [{ id: 'note-a', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
                'clip-b': [{ id: 'note-b', pitch: 64, startBeat: 3, duration: 1, velocity: 90 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
            migratedAbsoluteNoteClipIds: ['clip-b'],
        });
        const lane = seedLane(
            [
                { id: 'take-a', clipId: 'clip-a', startBeat: 0, endBeat: 8 },
                { id: 'take-b', clipId: 'clip-b', startBeat: 0, endBeat: 8 },
            ],
            [{ startBeat: 0, endBeat: 8, takeId: 'take-b' }]
        );
        const originalClips = structuredClone(liveClips());
        const originalMidi = structuredClone(midiStore.value!);
        const depthBefore = undoDepth();

        expect(flattenComp(TRACK_ID)).toBe(true);
        const fragmentIds = liveClips().map((clip) => clip.id);
        expect(undoDepth()).toBe(depthBefore + 1);

        // A lane for another track, added after the flatten: undo must put the
        // flattened lane back without touching it (#4081).
        const siblingLane = createTakeLane('track-2');
        takeLaneStore.set({ lanes: [...takeLaneStore.value!.lanes, siblingLane] });

        await undo();
        expect(liveClips()).toEqual(originalClips);
        expect(midiStore.value).toEqual(originalMidi);
        expect(laneIds()).toEqual([lane.id, siblingLane.id]);

        await redo();
        expect(liveClips().map((clip) => clip.id)).toEqual(fragmentIds);
        expect(midiStore.value!.notesByClipId[fragmentIds[0]!]).toMatchObject([{ pitch: 64 }]);
        expect(laneIds()).toEqual([siblingLane.id]);
    });

    it('removes a lane that selects nothing and leaves the clips alone', () => {
        const clip = ClipDummy.create({ id: 'clip-a', trackId: TRACK_ID, startBeat: 0, endBeat: 8 });
        seedTrack([clip]);
        seedLane([{ id: 'take-a', clipId: 'clip-a', startBeat: 0, endBeat: 8 }], []);
        const depthBefore = undoDepth();

        expect(flattenComp(TRACK_ID)).toBe(true);

        expect(laneIds()).toEqual([]);
        expect(liveClips()).toEqual([clip]);
        expect(undoDepth()).toBe(depthBefore + 1);
    });

    it('refuses a track with no take lane', () => {
        const clip = ClipDummy.create({ id: 'clip-a', trackId: TRACK_ID, startBeat: 0, endBeat: 8 });
        seedTrack([clip]);

        expect(flattenComp(TRACK_ID)).toBe(false);

        expect(liveClips()).toEqual([clip]);
        expect(undoDepth()).toBe(0);
    });

    it('refuses to flatten a clip carrying a gain envelope', () => {
        // The envelope is keyed by clip id, and the fragments are new ids: a
        // silent flatten would drop audible clip gain.
        const clip = ClipDummy.create({
            id: 'clip-a',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'buf-a',
        });
        seedTrack([clip]);
        const lane = seedLane(
            [{ id: 'take-a', clipId: 'clip-a', startBeat: 0, endBeat: 8 }],
            [{ startBeat: 2, endBeat: 4, takeId: 'take-a' }]
        );
        setEnvelope('clip-a', {
            clipId: 'clip-a',
            enabled: true,
            points: [{ id: 'point-1', beatOffset: 1, gainDb: -6 }],
        });

        expect(flattenComp(TRACK_ID)).toBe(false);

        // The satellite guard is what refused, before any clip was touched.
        // Stores alone cannot show that: with the guard gone the clip
        // transaction refuses the same input further down and leaves exactly
        // this state behind, so only the message and the untouched transaction
        // separate the two.
        expect(warnings()).toEqual([expect.stringContaining('gain envelope or warp state')]);
        expect(restoreClipGlueState).not.toHaveBeenCalled();
        expect(liveClips()).toEqual([clip]);
        expect(laneIds()).toEqual([lane.id]);
        expect(undoDepth()).toBe(0);
    });

    it('refuses to flatten a clip carrying clip-scoped automation', () => {
        // The lane is keyed to the source clip id, and the fragments are new
        // ids: a silent flatten would leave the automation pointing at a clip
        // the track no longer holds.
        const clip = ClipDummy.create({
            id: 'clip-a',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'buf-a',
        });
        seedTrack([clip]);
        const lane = seedLane(
            [{ id: 'take-a', clipId: 'clip-a', startBeat: 0, endBeat: 8 }],
            [{ startBeat: 2, endBeat: 4, takeId: 'take-a' }]
        );
        automationStore.set({ lanes: [clipAutomationLane('lane-clip-a-gain', 'clip-a')] });

        expect(flattenComp(TRACK_ID)).toBe(false);

        expect(warnings()).toEqual([expect.stringContaining('clip-scoped automation')]);
        expect(restoreClipGlueState).not.toHaveBeenCalled();
        expect(liveClips()).toEqual([clip]);
        expect(laneIds()).toEqual([lane.id]);
        expect(automationStore.value!.lanes.map((automationLane) => automationLane.id)).toEqual(['lane-clip-a-gain']);
        expect(undoDepth()).toBe(0);
    });

    it('puts the lane back when the apply transaction is refused', () => {
        const clip = ClipDummy.create({
            id: 'clip-a',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'buf-a',
        });
        seedTrack([clip]);
        const lane = seedLane(
            [{ id: 'take-a', clipId: 'clip-a', startBeat: 0, endBeat: 8 }],
            [{ startBeat: 2, endBeat: 4, takeId: 'take-a' }]
        );
        const leadingLane = seedLeadingLane(lane);
        vi.mocked(restoreClipGlueState).mockReturnValueOnce(false);

        expect(flattenComp(TRACK_ID)).toBe(false);
        expect(restoreClipGlueState).toHaveBeenCalledTimes(1);

        // The lane comes off before the replacement is attempted, so a refused
        // apply has to put it back — at its own index — rather than leave the
        // track without the comp it still plays.
        expect(laneIds()).toEqual([leadingLane.id, lane.id]);
        expect(liveClips()).toEqual([clip]);
        expect(warnings()).toEqual([expect.stringContaining('the clip replacement was refused')]);
        expect(undoDepth()).toBe(0);
    });

    it('leaves the clips and the retired lane alone when the undo transaction is refused', async () => {
        const clip = ClipDummy.create({
            id: 'clip-a',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'buf-a',
        });
        seedTrack([clip]);
        seedLane(
            [{ id: 'take-a', clipId: 'clip-a', startBeat: 0, endBeat: 8 }],
            [{ startBeat: 2, endBeat: 4, takeId: 'take-a' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);

        // One fragment moved after the flatten: the transaction no longer
        // recognises the clip set it is being asked to retire, so it refuses
        // and the originals cannot come back. The lane must not come back
        // either — its takes name clips the track would not hold.
        const fragments = liveClips();
        trackStore.set({
            tracks: [
                {
                    ...trackStore.value!.tracks[0]!,
                    clips: [{ ...fragments[0]!, startBeat: 1 }, ...fragments.slice(1)],
                },
            ],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const clipsBeforeUndo = structuredClone(liveClips());
        vi.clearAllMocks();

        const result = await undo();

        expect(liveClips()).toEqual(clipsBeforeUndo);
        expect(laneIds()).toEqual([]);
        expect(warnings()).toEqual([expect.stringContaining('undoing the flatten was refused')]);
        // The musician asked for this and nothing happened, so it has to be
        // said out loud rather than left in a developer log.
        expect(notifyUserMock.mock.calls).toEqual([
            ['Failed to undo flatten comp - the clips no longer match the flattened result', 'error'],
        ]);
        // An undo callback reports nothing back to `Command`, so the entry is
        // consumed either way and moves to `future`, leaving redo reachable
        // rather than wedging the stack. The refusal shows in the stores.
        expect(result.headConsumed).toBe(true);
        expect(undoStore.value!.past).toEqual([]);
        expect(undoStore.value!.future.map((entry) => entry.label)).toEqual(['Flatten comp']);
    });

    it('keeps the restored lane in place when the redo transaction is refused', async () => {
        const clip = ClipDummy.create({
            id: 'clip-a',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'buf-a',
        });
        seedTrack([clip]);
        const lane = seedLane(
            [{ id: 'take-a', clipId: 'clip-a', startBeat: 0, endBeat: 8 }],
            [{ startBeat: 2, endBeat: 4, takeId: 'take-a' }]
        );
        const leadingLane = seedLeadingLane(lane);

        expect(flattenComp(TRACK_ID)).toBe(true);
        await undo();
        expect(liveClips()).toEqual([clip]);
        expect(laneIds()).toEqual([leadingLane.id, lane.id]);

        // The original clip trimmed after the undo: the redo's transaction no
        // longer matches the clip set it would retire. A lane added meanwhile
        // pins where the restored lane belongs.
        const siblingLane = createTakeLane('track-2');
        takeLaneStore.set({ lanes: [...takeLaneStore.value!.lanes, siblingLane] });
        trackStore.set({
            tracks: [{ ...trackStore.value!.tracks[0]!, clips: [{ ...clip, endBeat: 6 }] }],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const clipsBeforeRedo = structuredClone(liveClips());
        vi.clearAllMocks();

        await redo();

        expect(liveClips()).toEqual(clipsBeforeRedo);
        // Back at the index it was captured at, not at the head of the store.
        expect(laneIds()).toEqual([leadingLane.id, lane.id, siblingLane.id]);
        expect(warnings()).toEqual([expect.stringContaining('redoing the flatten was refused')]);
        expect(notifyUserMock.mock.calls).toEqual([
            ['Failed to redo flatten comp - the clips no longer match the flattened state', 'error'],
        ]);
        // Reported not-applied: the entry leaves `future` and never reaches
        // `past`, so the entries behind it stay redoable instead of queueing
        // behind a forward path that can no longer run.
        expect(undoStore.value!.future).toEqual([]);
        expect(undoStore.value!.past).toEqual([]);
    });

    it('re-applies the flatten when a projection gave the track a lane while it was undone', async () => {
        const clip = ClipDummy.create({
            id: 'clip-a',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'buf-a',
        });
        seedTrack([clip]);
        seedLane(
            [{ id: 'take-a', clipId: 'clip-a', startBeat: 0, endBeat: 8 }],
            [{ startBeat: 2, endBeat: 4, takeId: 'take-a' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);
        expect(laneIds()).toEqual([]);
        // The comp's own programme: the take over the region, the source either side.
        expect(liveClips()).toHaveLength(3);

        // A projection — a collaborator's write, with no local undo entry — adds a clip to
        // the track and places the track's lane with a take and comp region of its own.
        // Neither names a clip this flatten affects.
        const projectedClip = ClipDummy.create({
            id: 'clip-projected',
            trackId: TRACK_ID,
            startBeat: 8,
            endBeat: 12,
            audioBufferId: 'buf-projected',
        });
        const projectedTake = {
            id: 'take-projected',
            clipId: 'clip-projected',
            name: 'Projected take',
            startBeat: 8,
            endBeat: 12,
            selected: false,
        };
        const projectedRegion = { startBeat: 8, endBeat: 12, takeId: 'take-projected' };
        trackStore.set({
            tracks: [{ ...trackStore.value!.tracks[0]!, clips: [...liveClips(), projectedClip] }],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const projectedLane = {
            ...createTakeLane(TRACK_ID),
            takes: [projectedTake],
            activeCompRegions: [projectedRegion],
        };
        takeLaneStore.set({ lanes: [projectedLane] });
        vi.clearAllMocks();

        await undo();

        // The captured take merged into the projection's lane — the id the redo's presence
        // test and removal still used.
        expect(liveClips().map((liveClip) => liveClip.id)).toEqual(['clip-a', 'clip-projected']);
        expect(laneIds()).toEqual([projectedLane.id]);
        expect(takeLaneStore.value!.lanes[0]!.takes.map((take) => take.id)).toEqual(['take-a', 'take-projected']);

        await redo();

        // Retiring the merged take is what lets the clip replacement run: a take naming a
        // clip the transaction replaces makes it refuse. Without that the redo reports
        // not-applied and the entry is dropped, for a forward effect that still applies.
        expect(liveClips().map((liveClip) => liveClip.audioBufferId)).toEqual([
            'buf-a',
            'buf-a',
            'buf-a',
            'buf-projected',
        ]);
        // The projection's own take and region are not this replay's to retire.
        expect(laneIds()).toEqual([projectedLane.id]);
        const redoneLane = takeLaneStore.value!.lanes[0]!;
        expect(redoneLane.takes.map((take) => take.id)).toEqual(['take-projected']);
        expect(redoneLane.activeCompRegions).toEqual([projectedRegion]);
        expect(warnings()).toEqual([]);
        expect(notifyUserMock.mock.calls).toEqual([]);
        expect(undoStore.value!.past.map((entry) => entry.label)).toEqual(['Flatten comp']);
        expect(undoStore.value!.future).toEqual([]);
    });

    it('does not revive a take whose clip is gone when the undo puts the lane back', async () => {
        const clip = ClipDummy.create({
            id: 'clip-a',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'buf-a',
        });
        seedTrack([clip]);
        // The lane holds a live take and an orphan one — a take whose clip the project no
        // longer holds, left by a write that retired the clip without its take — each with
        // the comp region that selects it.
        seedLane(
            [
                { id: 'take-live', clipId: 'clip-a', startBeat: 0, endBeat: 8 },
                { id: 'take-orphan', clipId: 'clip-gone', startBeat: 4, endBeat: 6 },
            ],
            [
                { startBeat: 2, endBeat: 4, takeId: 'take-live' },
                { startBeat: 4, endBeat: 6, takeId: 'take-orphan' },
            ]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);
        expect(laneIds()).toEqual([]);

        await undo();

        // Only the take whose clip exists belongs in the lane, and only its region with it.
        const lane = takeLaneStore.value!.lanes[0]!;
        expect(lane.takes.map((take) => take.id)).toEqual(['take-live']);
        expect(lane.activeCompRegions).toEqual([{ startBeat: 2, endBeat: 4, takeId: 'take-live' }]);
        // A region naming a take the lane does not hold still advances the resolver's gap
        // cursor over its span, so the track's own material goes silent there in playback
        // and in the offline render.
        const programme = resolveClipsWithComping(TRACK_ID, liveClips());
        expect(programme.map((fragment) => [fragment.startBeat, fragment.endBeat])).toEqual([
            [0, 2],
            [2, 4],
            [4, 8],
        ]);
    });

    it('does not re-add a take whose clip is gone when the undo merges into a landed lane (#4559)', async () => {
        const clip = ClipDummy.create({
            id: 'clip-a',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'buf-a',
        });
        seedTrack([clip]);
        // The captured lane holds a live take and an orphan one — a take whose clip the
        // project no longer holds — each with the comp region that selects it.
        seedLane(
            [
                { id: 'take-live', clipId: 'clip-a', startBeat: 0, endBeat: 8 },
                { id: 'take-orphan', clipId: 'clip-gone', startBeat: 4, endBeat: 6 },
            ],
            [
                { startBeat: 2, endBeat: 4, takeId: 'take-live' },
                { startBeat: 4, endBeat: 6, takeId: 'take-orphan' },
            ]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);
        expect(laneIds()).toEqual([]);

        // A projection gives the track a lane before the undo, so the undo merges the
        // captured lane into it — the merge branch, where the liveness rule runs
        // through the ids the merge may re-add rather than the lane it places.
        const projectedClip = ClipDummy.create({
            id: 'clip-projected',
            trackId: TRACK_ID,
            startBeat: 8,
            endBeat: 12,
            audioBufferId: 'buf-projected',
        });
        const projectedTake = {
            id: 'take-projected',
            clipId: 'clip-projected',
            name: 'Projected take',
            startBeat: 8,
            endBeat: 12,
            selected: false,
        };
        trackStore.set({
            tracks: [{ ...trackStore.value!.tracks[0]!, clips: [...liveClips(), projectedClip] }],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        takeLaneStore.set({
            lanes: [{ ...createTakeLane(TRACK_ID), takes: [projectedTake], activeCompRegions: [] }],
        });
        vi.clearAllMocks();

        await undo();

        // The merge may re-add only what is still live: the orphan take stays out, and
        // its region with it — a region naming a take the lane does not hold still
        // advances the resolver's gap cursor over its span, silencing the track's own
        // material there in playback and in the render.
        const lane = takeLaneStore.value!.lanes[0]!;
        expect(lane.takes.map((take) => take.id)).toEqual(['take-live', 'take-projected']);
        expect(lane.activeCompRegions).toEqual([{ startBeat: 2, endBeat: 4, takeId: 'take-live' }]);
    });

    it('refused undo followed by redo leaves the lane retired and drops the entry', async () => {
        const clip = ClipDummy.create({
            id: 'clip-a',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'buf-a',
        });
        seedTrack([clip]);
        seedLane(
            [{ id: 'take-a', clipId: 'clip-a', startBeat: 0, endBeat: 8 }],
            [{ startBeat: 2, endBeat: 4, takeId: 'take-a' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);

        // One fragment moved after the flatten refuses both directions. The
        // redo removes no lane of its own — the refused undo already left it
        // retired — so putting it back would revive takes naming the retired
        // source clips, a comp no resolver can play and no undo can repair.
        const fragments = liveClips();
        trackStore.set({
            tracks: [
                {
                    ...trackStore.value!.tracks[0]!,
                    clips: [{ ...fragments[0]!, startBeat: 1 }, ...fragments.slice(1)],
                },
            ],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        vi.clearAllMocks();

        await undo();
        const clipsBeforeRedo = structuredClone(liveClips());
        await redo();

        expect(laneIds()).toEqual([]);
        expect(liveClips()).toEqual(clipsBeforeRedo);
        expect(warnings()).toEqual([
            expect.stringContaining('undoing the flatten was refused'),
            expect.stringContaining('redoing the flatten was refused'),
        ]);
        expect(notifyUserMock.mock.calls).toEqual([
            ['Failed to undo flatten comp - the clips no longer match the flattened result', 'error'],
            ['Failed to redo flatten comp - the clips no longer match the flattened state', 'error'],
        ]);
        // Reported not-applied: the entry leaves both stacks, so nothing can
        // reach this state again.
        expect(undoStore.value!.future).toEqual([]);
        expect(undoStore.value!.past).toEqual([]);
    });

    it('refuses to flatten a MIDI take whose probability roll depends on its clip id', () => {
        const clip = ClipDummy.create({
            id: 'clip-a',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
        });
        seedTrack([clip], 'midi');
        midiStore.set({
            notesByClipId: {
                'clip-a': [{ id: 'note-a', pitch: 60, startBeat: 1, duration: 1, velocity: 100, probability: 50 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const originalMidi = structuredClone(midiStore.value!);
        const lane = seedLane(
            [{ id: 'take-a', clipId: 'clip-a', startBeat: 0, endBeat: 8 }],
            [{ startBeat: 2, endBeat: 4, takeId: 'take-a' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(false);

        expect(liveClips()).toEqual([clip]);
        expect(midiStore.value).toEqual(originalMidi);
        expect(laneIds()).toEqual([lane.id]);
        expect(undoDepth()).toBe(0);
    });

    it('materializes only the promoted selected take clip when activeCompRegions is empty and supports undo', async () => {
        clearUndoHistory();
        const clip1 = ClipDummy.create({
            id: 'clip-1',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'buf-1',
        });
        const clip2 = ClipDummy.create({
            id: 'clip-2',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'buf-2',
        });
        seedTrack([clip1, clip2]);

        const lane = seedLane(
            [
                { id: 'take-1', clipId: 'clip-1', startBeat: 0, endBeat: 8, selected: false },
                { id: 'take-2', clipId: 'clip-2', startBeat: 0, endBeat: 8, selected: true },
            ],
            []
        );

        expect(flattenComp(TRACK_ID)).toBe(true);
        expect(liveClips()).toHaveLength(1);
        expect(liveClips()[0]).toMatchObject({ audioBufferId: 'buf-2', startBeat: 0, endBeat: 8 });
        expect(liveClips().some((clip) => clip.audioBufferId === 'buf-1')).toBe(false);
        expect(laneIds()).toEqual([]);

        await undo();
        expect(liveClips().map((c) => c.id)).toEqual(['clip-1', 'clip-2']);
        expect(laneIds()).toEqual([lane.id]);
        const restoredLane = takeLaneStore.value!.lanes.find((l) => l.id === lane.id);
        const restoredTake2 = restoredLane?.takes.find((t) => t.id === 'take-2');
        expect(restoredTake2?.selected).toBe(true);
    });

    it('filters loop-recorded MIDI comp fragments to each selected recording pass and strips resolver fields', async () => {
        const clip = ClipDummy.create({
            id: 'clip-loop',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
        });
        seedTrack([clip], 'midi');
        midiStore.set({
            notesByClipId: {
                'clip-loop': [
                    { id: 'n-pass0', pitch: 60, startBeat: 1, duration: 1, velocity: 100, recordingPassIndex: 0 },
                    { id: 'n-pass1', pitch: 64, startBeat: 1, duration: 1, velocity: 90, recordingPassIndex: 1 },
                    { id: 'n-pass1-late', pitch: 67, startBeat: 5, duration: 1, velocity: 95, recordingPassIndex: 1 },
                    { id: 'n-manual', pitch: 72, startBeat: 2, duration: 0.5, velocity: 80 },
                ],
            },
            ccByClipId: {
                'clip-loop': [{ id: 'cc-1', controller: 64, value: 127, beat: 1, channel: 0 }],
            },
            pitchBendByClipId: {
                'clip-loop': [{ id: 'pb-1', value: 2048, beat: 1.5, channel: 0 }],
            },
        });
        const lane = seedLane(
            [
                { id: 'take-p0', clipId: 'clip-loop', startBeat: 0, endBeat: 8, recordingPassIndex: 0 },
                { id: 'take-p1', clipId: 'clip-loop', startBeat: 0, endBeat: 8, recordingPassIndex: 1 },
            ],
            [
                { startBeat: 0, endBeat: 4, takeId: 'take-p0' },
                { startBeat: 4, endBeat: 8, takeId: 'take-p1' },
            ]
        );
        const originalClips = structuredClone(liveClips());
        const originalMidi = structuredClone(midiStore.value!);
        const notesBeforeFlatten = projectedProgrammeNotes();

        expect(flattenComp(TRACK_ID)).toBe(true);
        expect(projectedProgrammeNotes()).toEqual(notesBeforeFlatten);

        const flattened = liveClips();
        expect(flattened).toHaveLength(2);
        for (const key of [
            'regionStartBeat',
            'regionEndBeat',
            'sourceStartBeat',
            'midiTakeRecordingPassIndex',
            'midiTakeSource',
            'midiTakeId',
        ]) {
            expect(flattened.filter((fragment) => Object.hasOwn(fragment, key))).toEqual([]);
        }

        const firstFragment = flattened[0]!;
        const secondFragment = flattened[1]!;
        expect(firstFragment).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(secondFragment).toMatchObject({ startBeat: 4, endBeat: 8, midiOffsetBeats: 4 });

        // First fragment selected pass 0: keeps pass 0 + untagged manual notes, drops pass 1.
        const firstNotes = midiStore.value!.notesByClipId[firstFragment.id] ?? [];
        expect(firstNotes.map((note) => note.pitch)).toEqual([60, 72]);
        expect(firstNotes.some((note) => Object.hasOwn(note, 'recordingPassIndex'))).toBe(false);

        // Second fragment selected pass 1: keeps pass 1 + untagged manual notes, drops pass 0.
        const secondNotes = midiStore.value!.notesByClipId[secondFragment.id] ?? [];
        expect(secondNotes.map((note) => note.pitch)).toEqual([64, 67, 72]);
        expect(secondNotes.some((note) => Object.hasOwn(note, 'recordingPassIndex'))).toBe(false);

        // Controllers and pitch bends fan out cleanly with fresh ids.
        expect(midiStore.value!.ccByClipId[firstFragment.id]).toMatchObject([{ controller: 64, value: 127, beat: 1 }]);
        expect(midiStore.value!.pitchBendByClipId[secondFragment.id]).toMatchObject([{ value: 2048, beat: 1.5 }]);

        // Undo restores the original multi-pass clip, notes (with recordingPassIndex), and take lane.
        await undo();
        expect(liveClips()).toEqual(originalClips);
        expect(midiStore.value).toEqual(originalMidi);
        expect(laneIds()).toEqual([lane.id]);

        // Redo restores the flattened pass-filtered fragments.
        await redo();
        expect(liveClips().map((fragment) => fragment.id)).toEqual([firstFragment.id, secondFragment.id]);
        expect((midiStore.value!.notesByClipId[firstFragment.id] ?? []).map((note) => note.pitch)).toEqual([60, 72]);
        expect((midiStore.value!.notesByClipId[secondFragment.id] ?? []).map((note) => note.pitch)).toEqual([
            64, 67, 72,
        ]);
        expect(laneIds()).toEqual([]);
    });

    it('materializes frozen midiTakeSource rows and exact source offset on flatten and restores on undo/redo', async () => {
        // Post-split right clip has midiOffsetBeats: 0 and completely different live rows,
        // while the frozen take holds the original pre-split notes, CCs, and pitch bends
        // anchored at sourceEntryBeat: 4, phaseHeadBeat: 0 (so at fragment startBeat 4,
        // the source reads beat 8).
        const splitRightClip = ClipDummy.create({
            id: 'clip-right',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 4,
            endBeat: 8,
        });
        seedTrack([splitRightClip], 'midi');
        midiStore.set({
            notesByClipId: {
                'clip-right': [{ id: 'live-other', pitch: 48, startBeat: 0.5, duration: 1, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const frozenSource = {
            sourceClipId: 'clip-original',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            id: 'frozen-p0',
                            pitch: 60,
                            startBeat: 8.5,
                            duration: 1,
                            velocity: 100,
                            recordingPassIndex: 0,
                        },
                        {
                            id: 'frozen-p1',
                            pitch: 67,
                            startBeat: 8.5,
                            duration: 1,
                            velocity: 110,
                            recordingPassIndex: 1,
                        },
                        { id: 'frozen-manual', pitch: 72, startBeat: 9.5, duration: 0.5, velocity: 90 },
                    ],
                },
                controlChanges: {
                    present: true,
                    value: [{ id: 'frozen-cc', controller: 1, value: 80, beat: 8.25, channel: 0 }],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'frozen-pb', value: 4096, beat: 8.75, channel: 0 }],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        const lane = seedLane(
            [
                {
                    id: 'take-frozen',
                    clipId: 'clip-right',
                    startBeat: 4,
                    endBeat: 8,
                    sourceOffsetBeats: 4,
                    recordingPassIndex: 1,
                    midiSource: frozenSource,
                },
            ],
            [{ startBeat: 4, endBeat: 8, takeId: 'take-frozen' }]
        );
        const originalClips = structuredClone(liveClips());
        const originalMidi = structuredClone(midiStore.value!);
        const notesBeforeFlatten = projectedProgrammeNotes();

        expect(flattenComp(TRACK_ID)).toBe(true);
        expect(projectedProgrammeNotes()).toEqual(notesBeforeFlatten);

        const flattened = liveClips();
        expect(flattened).toHaveLength(1);
        const fragment = flattened[0]!;
        expect(fragment).toMatchObject({ startBeat: 4, endBeat: 8, midiOffsetBeats: 8 });
        for (const key of [
            'regionStartBeat',
            'regionEndBeat',
            'sourceStartBeat',
            'midiTakeRecordingPassIndex',
            'midiTakeSource',
            'midiTakeId',
        ]) {
            expect(Object.hasOwn(fragment, key)).toBe(false);
        }

        // Materialized from frozenSource (filtered to pass 1 + manual), NOT from live clip-right (pitch 48).
        const fragmentNotes = midiStore.value!.notesByClipId[fragment.id] ?? [];
        expect(fragmentNotes).toMatchObject([
            { pitch: 67, startBeat: 8.5, duration: 1, velocity: 110 },
            { pitch: 72, startBeat: 9.5, duration: 0.5, velocity: 90 },
        ]);
        expect(fragmentNotes.every((note) => note.id !== 'frozen-p1' && note.id !== 'frozen-manual')).toBe(true);
        expect(midiStore.value!.ccByClipId[fragment.id]).toMatchObject([
            { controller: 1, value: 80, beat: 8.25, channel: 0 },
        ]);
        expect(midiStore.value!.pitchBendByClipId[fragment.id]).toMatchObject([
            { value: 4096, beat: 8.75, channel: 0 },
        ]);
        expect(Object.hasOwn(midiStore.value!.notesByClipId, 'clip-right')).toBe(false);

        await undo();
        expect(liveClips()).toEqual(originalClips);
        expect(midiStore.value).toEqual(originalMidi);
        expect(laneIds()).toEqual([lane.id]);

        await redo();
        expect(liveClips().map((clip) => clip.id)).toEqual([fragment.id]);
        expect(midiStore.value!.notesByClipId[fragment.id]?.map((note) => note.pitch)).toEqual([67, 72]);
        expect(laneIds()).toEqual([]);
    });

    it('clips frozen midiTakeSource rows to Delete Time readStartBeat and readEndBeat bounds on flatten', () => {
        const clip = ClipDummy.create({
            id: 'clip-bounded',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 2,
            endBeat: 10,
            loopEnabled: true,
            loopLength: 4,
        });
        seedTrack([clip], 'midi');
        midiStore.set(EMPTY_MIDI);
        const boundedSource = {
            sourceClipId: 'clip-orig',
            rows: {
                notes: {
                    present: true,
                    value: [
                        // Before readStartBeat: must not survive or fold into the loop.
                        { id: 'before-cut', pitch: 55, startBeat: 1, duration: 1, velocity: 100 },
                        // Crosses readStartBeat (4): must be trimmed to [4, 5).
                        { id: 'cross-start', pitch: 60, startBeat: 3, duration: 2, velocity: 100 },
                        // Inside [4, 7): kept intact.
                        { id: 'inside', pitch: 64, startBeat: 5, duration: 1, velocity: 100 },
                        // Crosses readEndBeat (7): must be trimmed to [6.5, 7).
                        { id: 'cross-end', pitch: 67, startBeat: 6.5, duration: 2, velocity: 100 },
                        // After readEndBeat (7): dropped.
                        { id: 'after-cut', pitch: 72, startBeat: 7.5, duration: 1, velocity: 100 },
                    ],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-carry', controller: 64, value: 127, beat: 2, channel: 0 },
                        { id: 'cc-inside', controller: 1, value: 64, beat: 5, channel: 0 },
                        { id: 'cc-after', controller: 1, value: 120, beat: 7.5, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [
                        { id: 'pb-carry', value: 1024, beat: 2, channel: 0 },
                        { id: 'pb-inside', value: 2048, beat: 5, channel: 0 },
                        { id: 'pb-at-end', value: 4096, beat: 7, channel: 0 },
                    ],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 2,
            passLengthBeats: 4,
            readStartBeat: 4,
            readEndBeat: 7,
        };
        seedLane(
            [
                {
                    id: 'take-bounded',
                    clipId: 'clip-bounded',
                    startBeat: 2,
                    endBeat: 10,
                    midiSource: boundedSource,
                },
            ],
            [{ startBeat: 2, endBeat: 10, takeId: 'take-bounded' }]
        );
        const notesBeforeFlatten = projectedProgrammeNotes();

        expect(flattenComp(TRACK_ID)).toBe(true);
        expect(projectedProgrammeNotes()).toEqual(notesBeforeFlatten);

        const fragment = liveClips()[0]!;
        expect(fragment).toMatchObject({
            startBeat: 2,
            endBeat: 10,
            midiOffsetBeats: 4,
            loopEnabled: true,
            loopLength: 4,
        });
        expect(midiStore.value!.notesByClipId[fragment.id]).toMatchObject([
            { pitch: 60, startBeat: 4, duration: 1 },
            { pitch: 64, startBeat: 5, duration: 1 },
            { pitch: 67, startBeat: 6.5, duration: 0.5 },
        ]);
        expect(midiStore.value!.ccByClipId[fragment.id]).toMatchObject([
            { controller: 64, value: 127, beat: 2 },
            { controller: 1, value: 64, beat: 5 },
        ]);
        expect(midiStore.value!.pitchBendByClipId[fragment.id]).toMatchObject([
            { value: 1024, beat: 2 },
            { value: 2048, beat: 5 },
        ]);
    });

    it('refuses to flatten a frozen midiTakeSource containing an identity-dependent probability note', () => {
        const clip = ClipDummy.create({
            id: 'clip-frozen-prob',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 4,
        });
        seedTrack([clip], 'midi');
        midiStore.set(EMPTY_MIDI);
        const lane = seedLane(
            [
                {
                    id: 'take-frozen-prob',
                    clipId: 'clip-frozen-prob',
                    startBeat: 0,
                    endBeat: 4,
                    midiSource: {
                        sourceClipId: 'clip-orig',
                        rows: {
                            notes: {
                                present: true,
                                value: [
                                    {
                                        id: 'n-prob',
                                        pitch: 60,
                                        startBeat: 1,
                                        duration: 1,
                                        velocity: 100,
                                        probability: 50,
                                    },
                                ],
                            },
                            controlChanges: { present: false, value: [] },
                            pitchBends: { present: false, value: [] },
                        },
                        sourceEntryBeat: 0,
                        sourceEndBeat: 4,
                        phaseHeadBeat: 0,
                        passLengthBeats: 4,
                    },
                },
            ],
            [{ startBeat: 0, endBeat: 4, takeId: 'take-frozen-prob' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(false);
        expect(liveClips()).toEqual([clip]);
        expect(laneIds()).toEqual([lane.id]);
        expect(undoDepth()).toBe(0);
    });

    it('forwards fragmentStartBeat and fragmentEndBeat so pre-readStartBeat carries and closing pedal lifts survive flatten', () => {
        // Fragment [3, 7) starts BEFORE readStartBeat (4) and ends AT readEndBeat (7).
        // Dropping fragmentStartBeat/fragmentEndBeat from `toMidiFanOutCopy` would skip
        // pre-readStartBeat projection and drop the closing pedal lift at beat 7.
        const clip = ClipDummy.create({
            id: 'clip-overhang',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 3,
            endBeat: 7,
        });
        seedTrack([clip], 'midi');
        midiStore.set(EMPTY_MIDI);
        seedLane(
            [
                {
                    id: 'take-overhang',
                    clipId: 'clip-overhang',
                    startBeat: 3,
                    endBeat: 7,
                    midiSource: {
                        sourceClipId: 'clip-orig',
                        rows: {
                            notes: {
                                present: true,
                                value: [{ id: 'n-in', pitch: 62, startBeat: 5, duration: 1, velocity: 100 }],
                            },
                            controlChanges: {
                                present: true,
                                value: [
                                    { id: 'rpn-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                                    { id: 'rpn-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                                    { id: 'rpn-data', controller: 6, value: 12, beat: 1, channel: 0 },
                                    { id: 'rpn-null-msb', controller: 101, value: 127, beat: 2, channel: 0 },
                                    { id: 'rpn-null-lsb', controller: 100, value: 127, beat: 2, channel: 0 },
                                    { id: 'cc-carry', controller: 1, value: 64, beat: 2, channel: 0 },
                                    { id: 'cc-closing-lift', controller: 64, value: 0, beat: 7, channel: 0 },
                                ],
                            },
                            pitchBends: {
                                present: true,
                                value: [{ id: 'pb-carry', value: 2048, beat: 2, channel: 0 }],
                            },
                        },
                        sourceEntryBeat: 4,
                        sourceEndBeat: 8,
                        phaseHeadBeat: 4,
                        passLengthBeats: 4,
                        readStartBeat: 4,
                        readEndBeat: 7,
                    },
                },
            ],
            [{ startBeat: 3, endBeat: 7, takeId: 'take-overhang' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);

        const fragment = liveClips()[0]!;
        expect(fragment).toMatchObject({ startBeat: 3, endBeat: 7, midiOffsetBeats: 3 });
        expect(
            (midiStore.value!.ccByClipId[fragment.id] ?? []).map(({ controller, value, beat }) => ({
                controller,
                value,
                beat,
            }))
        ).toEqual([
            { controller: 101, value: 0, beat: 4 },
            { controller: 100, value: 0, beat: 4 },
            { controller: 6, value: 12, beat: 4 },
            { controller: 38, value: 0, beat: 4 },
            { controller: 101, value: 127, beat: 4 },
            { controller: 100, value: 127, beat: 4 },
            { controller: 1, value: 64, beat: 4 },
            { controller: 64, value: 0, beat: 7 },
        ]);
        expect(midiStore.value!.pitchBendByClipId[fragment.id]).toMatchObject([{ value: 2048, beat: 4 }]);
    });

    it('clears a stale non-zero host midiOffsetBeats when a frozen take resolves to source offset 0', () => {
        // Host clip carries midiOffsetBeats: 4, while the frozen take's own source offset
        // at startBeat 4 is sourceEntryBeat (0) + (4 - phaseHeadBeat (4)) = 0.
        const hostClip = ClipDummy.create({
            id: 'clip-nonzero-host',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 4,
            endBeat: 8,
            midiOffsetBeats: 4,
        });
        seedTrack([hostClip], 'midi');
        midiStore.set(EMPTY_MIDI);
        seedLane(
            [
                {
                    id: 'take-zero-offset',
                    clipId: 'clip-nonzero-host',
                    startBeat: 4,
                    endBeat: 8,
                    midiSource: {
                        sourceClipId: 'clip-orig',
                        rows: {
                            notes: {
                                present: true,
                                value: [{ id: 'n-zero', pitch: 65, startBeat: 1, duration: 1, velocity: 100 }],
                            },
                            controlChanges: { present: false, value: [] },
                            pitchBends: { present: false, value: [] },
                        },
                        sourceEntryBeat: 0,
                        sourceEndBeat: 4,
                        phaseHeadBeat: 4,
                        passLengthBeats: 4,
                    },
                },
            ],
            [{ startBeat: 4, endBeat: 8, takeId: 'take-zero-offset' }]
        );
        const notesBeforeFlatten = projectedProgrammeNotes();
        expect(notesBeforeFlatten).toEqual([{ pitch: 65, startBeat: 5, duration: 1 }]);

        expect(flattenComp(TRACK_ID)).toBe(true);

        const fragment = liveClips()[0]!;
        expect(Object.hasOwn(fragment, 'midiOffsetBeats')).toBe(false);
        expect(projectedProgrammeNotes()).toEqual(notesBeforeFlatten);
    });

    it('forwards loop geometry for frozen takes: preserves loop-end closing lifts and refuses mid-loop closing lifts', () => {
        const alignedClip = ClipDummy.create({
            id: 'clip-loop-aligned',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
            loopEnabled: true,
            loopLength: 4,
        });
        seedTrack([alignedClip], 'midi');
        midiStore.set(EMPTY_MIDI);
        seedLane(
            [
                {
                    id: 'take-loop-aligned',
                    clipId: 'clip-loop-aligned',
                    startBeat: 0,
                    endBeat: 8,
                    midiSource: {
                        sourceClipId: 'clip-orig',
                        rows: {
                            notes: {
                                present: true,
                                value: [{ id: 'n-1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
                            },
                            controlChanges: {
                                present: true,
                                value: [
                                    { id: 'cc-press', controller: 64, value: 127, beat: 0.5, channel: 0 },
                                    { id: 'cc-lift', controller: 64, value: 0, beat: 4, channel: 0 },
                                ],
                            },
                            pitchBends: { present: false, value: [] },
                        },
                        sourceEntryBeat: 0,
                        sourceEndBeat: 4,
                        phaseHeadBeat: 0,
                        passLengthBeats: 4,
                        readEndBeat: 4,
                    },
                },
            ],
            [{ startBeat: 0, endBeat: 8, takeId: 'take-loop-aligned' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);
        const alignedFragment = liveClips()[0]!;
        expect(midiStore.value!.ccByClipId[alignedFragment.id]).toMatchObject([
            { controller: 64, value: 127, beat: 0.5 },
            { controller: 64, value: 0, beat: 4 },
        ]);

        // Now a looped frozen take whose readEndBeat (3) lies strictly inside loopLength (4)
        // and closes Repeat 1 of [0, 7) with a pedal lift: must refuse cleanly.
        clearUndoHistory();
        const midLoopClip = ClipDummy.create({
            id: 'clip-loop-mid',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 7,
            loopEnabled: true,
            loopLength: 4,
        });
        seedTrack([midLoopClip], 'midi');
        midiStore.set(EMPTY_MIDI);
        const midLane = seedLane(
            [
                {
                    id: 'take-loop-mid',
                    clipId: 'clip-loop-mid',
                    startBeat: 0,
                    endBeat: 7,
                    midiSource: {
                        sourceClipId: 'clip-orig',
                        rows: {
                            notes: {
                                present: true,
                                value: [{ id: 'n-1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
                            },
                            controlChanges: {
                                present: true,
                                value: [
                                    { id: 'cc-press', controller: 64, value: 127, beat: 0.5, channel: 0 },
                                    { id: 'cc-lift-mid', controller: 64, value: 0, beat: 3, channel: 0 },
                                ],
                            },
                            pitchBends: { present: false, value: [] },
                        },
                        sourceEntryBeat: 0,
                        sourceEndBeat: 4,
                        phaseHeadBeat: 0,
                        passLengthBeats: 4,
                        readEndBeat: 3,
                    },
                },
            ],
            [{ startBeat: 0, endBeat: 7, takeId: 'take-loop-mid' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(false);
        expect(liveClips()).toEqual([midLoopClip]);
        expect(laneIds()).toEqual([midLane.id]);
        expect(undoDepth()).toBe(0);
    });

    it('caps looped frozen take notes to loopLength before readStartBeat clipping so flatten preserves exact playback', () => {
        const clip = ClipDummy.create({
            id: 'clip-loop-long-note',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
            loopEnabled: true,
            loopLength: 4,
        });
        seedTrack([clip], 'midi');
        midiStore.set(EMPTY_MIDI);
        seedLane(
            [
                {
                    id: 'take-loop-long',
                    clipId: 'clip-loop-long-note',
                    startBeat: 0,
                    endBeat: 8,
                    midiSource: {
                        sourceClipId: 'clip-orig',
                        rows: {
                            notes: {
                                present: true,
                                value: [{ id: 'n-long', pitch: 60, startBeat: 0, duration: 6, velocity: 100 }],
                            },
                            controlChanges: { present: false, value: [] },
                            pitchBends: { present: false, value: [] },
                        },
                        sourceEntryBeat: 0,
                        sourceEndBeat: 4,
                        phaseHeadBeat: 0,
                        passLengthBeats: 4,
                        readStartBeat: 3,
                    },
                },
            ],
            [{ startBeat: 0, endBeat: 8, takeId: 'take-loop-long' }]
        );

        const notesBeforeFlatten = projectedProgrammeNotes();
        expect(notesBeforeFlatten).toEqual([
            { pitch: 60, startBeat: 3, duration: 1 },
            { pitch: 60, startBeat: 7, duration: 1 },
        ]);

        expect(flattenComp(TRACK_ID)).toBe(true);
        expect(projectedProgrammeNotes()).toEqual(notesBeforeFlatten);
    });

    it('refuses to flatten when an earlier MIDI clip carries a channel pitch bend that would invert a later frozen take', () => {
        const earlierClip = ClipDummy.create({
            id: 'clip-earlier',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 4,
        });
        const laterClip = ClipDummy.create({
            id: 'clip-later',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 4,
            endBeat: 8,
        });
        seedTrack([earlierClip, laterClip], 'midi');
        midiStore.set({
            notesByClipId: { 'clip-earlier': [], 'clip-later': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-earlier': [{ id: 'pb-earlier', value: -4096, beat: 3.5, channel: 0 }],
            },
        });
        const originalMidi = structuredClone(midiStore.value!);
        const lane = seedLane(
            [
                {
                    id: 'take-later-bounded',
                    clipId: 'clip-later',
                    startBeat: 4,
                    endBeat: 8,
                    midiSource: {
                        sourceClipId: 'clip-orig',
                        rows: {
                            notes: {
                                present: true,
                                value: [
                                    {
                                        id: 'n-cross',
                                        pitch: 60,
                                        startBeat: 2,
                                        duration: 4,
                                        velocity: 100,
                                        pitchBend: 2000,
                                        channel: 0,
                                    },
                                ],
                            },
                            controlChanges: { present: false, value: [] },
                            pitchBends: { present: false, value: [] },
                        },
                        sourceEntryBeat: 4,
                        sourceEndBeat: 8,
                        phaseHeadBeat: 4,
                        passLengthBeats: 4,
                        readStartBeat: 4,
                    },
                },
            ],
            [{ startBeat: 4, endBeat: 8, takeId: 'take-later-bounded' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(false);
        expect(liveClips()).toEqual([earlierClip, laterClip]);
        expect(midiStore.value).toEqual(originalMidi);
        expect(laneIds()).toEqual([lane.id]);
        expect(undoDepth()).toBe(0);
    });

    it('forwards muted state so a muted earlier MIDI clip does not block flattening a later frozen take', () => {
        const mutedEarlierClip = ClipDummy.create({
            id: 'clip-earlier-muted',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 4,
            muted: true,
        });
        const laterClip = ClipDummy.create({
            id: 'clip-later',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 4,
            endBeat: 8,
        });
        seedTrack([mutedEarlierClip, laterClip], 'midi');
        midiStore.set({
            notesByClipId: { 'clip-earlier-muted': [], 'clip-later': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-earlier-muted': [{ id: 'pb-earlier-muted', value: -4096, beat: 3.5, channel: 0 }],
            },
        });
        seedLane(
            [
                {
                    id: 'take-later-bounded',
                    clipId: 'clip-later',
                    startBeat: 4,
                    endBeat: 8,
                    midiSource: {
                        sourceClipId: 'clip-orig',
                        rows: {
                            notes: {
                                present: true,
                                value: [
                                    {
                                        id: 'n-cross',
                                        pitch: 60,
                                        startBeat: 2,
                                        duration: 4,
                                        velocity: 100,
                                        pitchBend: 2000,
                                        channel: 0,
                                    },
                                ],
                            },
                            controlChanges: { present: false, value: [] },
                            pitchBends: { present: false, value: [] },
                        },
                        sourceEntryBeat: 4,
                        sourceEndBeat: 8,
                        phaseHeadBeat: 4,
                        passLengthBeats: 4,
                        readStartBeat: 4,
                    },
                },
            ],
            [{ startBeat: 4, endBeat: 8, takeId: 'take-later-bounded' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);
        expect(laneIds()).toEqual([]);
    });

    it('refuses to flatten when an earlier frozen take collapses a bend that would invert a later non-frozen MIDI clip', () => {
        const earlierClip = ClipDummy.create({
            id: 'clip-frozen-earlier',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 4,
        });
        const laterClip = ClipDummy.create({
            id: 'clip-nonfrozen-later',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 4,
            endBeat: 8,
            midiOffsetBeats: 4,
        });
        seedTrack([earlierClip, laterClip], 'midi');
        midiStore.set({
            notesByClipId: {
                'clip-frozen-earlier': [],
                'clip-nonfrozen-later': [
                    {
                        id: 'n-nonfrozen-cross',
                        pitch: 60,
                        startBeat: 1.5,
                        duration: 4,
                        velocity: 100,
                        pitchBend: 2000,
                        channel: 0,
                    },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const originalMidi = structuredClone(midiStore.value!);
        const earlierFrozenSource = {
            sourceClipId: 'clip-orig',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-collapsed', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
        };
        const lane = seedLane(
            [
                {
                    id: 'take-frozen-earlier',
                    clipId: 'clip-frozen-earlier',
                    startBeat: 0,
                    endBeat: 4,
                    midiSource: earlierFrozenSource,
                },
            ],
            [{ startBeat: 0, endBeat: 4, takeId: 'take-frozen-earlier' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(false);
        expect(liveClips()).toEqual([earlierClip, laterClip]);
        expect(midiStore.value).toEqual(originalMidi);
        expect(laneIds()).toEqual([lane.id]);
        expect(undoDepth()).toBe(0);

        // Non-inverting control: note starting at 2.5 beats owns its bend both before (1 < 2.5) and after (2 < 2.5).
        midiStore.set({
            notesByClipId: {
                'clip-frozen-earlier': [],
                'clip-nonfrozen-later': [
                    {
                        id: 'n-nonfrozen-safe',
                        pitch: 60,
                        startBeat: 2.5,
                        duration: 3,
                        velocity: 100,
                        pitchBend: 2000,
                        channel: 0,
                    },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(flattenComp(TRACK_ID)).toBe(true);
        expect(laneIds()).toEqual([]);
    });

    it('preserves all reconciled multi-message RPNs on non-dyadic triplet-beat frozen takes without ULP drift', () => {
        const startBeat = 4 / 3;
        const endBeat = 16 / 3;
        const clip = ClipDummy.create({
            id: 'clip-triplet-rpn',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat,
            endBeat,
        });
        seedTrack([clip], 'midi');
        midiStore.set(EMPTY_MIDI);
        const tripletSource = {
            sourceClipId: 'clip-orig',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'n-triplet', pitch: 60, startBeat: 2, duration: 1, velocity: 100 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 0.5, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 0.5, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 0.5, channel: 0 },
                        { id: 'rpn-null-msb', controller: 101, value: 127, beat: 0.5, channel: 0 },
                        { id: 'rpn-null-lsb', controller: 100, value: 127, beat: 0.5, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 4.1,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
        };
        seedLane(
            [
                {
                    id: 'take-triplet',
                    clipId: 'clip-triplet-rpn',
                    startBeat,
                    endBeat,
                    midiSource: tripletSource,
                },
            ],
            [{ startBeat, endBeat, takeId: 'take-triplet' }]
        );

        const preWindow = projectFrozenMidiTakeWindow({
            source: tripletSource,
            fragment: { startBeat, endBeat },
            absoluteOccurrenceIndex: 0,
            fromBeat: startBeat,
            toBeat: endBeat,
        });
        expect(preWindow).not.toBeNull();
        const expectedRpnSequence = preWindow!.controlChanges.map(({ controller, value, channel }) => ({
            controller,
            value,
            channel,
        }));
        expect(expectedRpnSequence).toEqual([
            { controller: 101, value: 0, channel: 0 },
            { controller: 100, value: 0, channel: 0 },
            { controller: 6, value: 12, channel: 0 },
            { controller: 38, value: 0, channel: 0 },
            { controller: 101, value: 127, channel: 0 },
            { controller: 100, value: 127, channel: 0 },
        ]);

        expect(flattenComp(TRACK_ID)).toBe(true);
        const flattened = liveClips()[0]!;
        const postControllers = projectClipControllerEvents({
            controlChanges: midiStore.value!.ccByClipId[flattened.id] ?? [],
            clip: {
                startBeat: flattened.startBeat,
                endBeat: flattened.endBeat,
                midiOffsetBeats: flattened.midiOffsetBeats,
            },
            fromBeat: Number.NEGATIVE_INFINITY,
            toBeat: flattened.endBeat,
        });
        expect(
            postControllers.map(({ controller, value, channel }) => ({
                controller,
                value,
                channel,
            }))
        ).toEqual(expectedRpnSequence);
    });

    it('forwards loopOriginBeat on preceding non-frozen looped clips when checking downstream frozen take bend ownership', () => {
        const anchoredEarlierClip = ClipDummy.create({
            id: 'clip-anchored-earlier',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 6,
            endBeat: 9,
            midiOffsetBeats: 6,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
        });
        const laterClip = ClipDummy.create({
            id: 'clip-later-after-anchored',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 9,
            endBeat: 13,
        });
        seedTrack([anchoredEarlierClip, laterClip], 'midi');
        midiStore.set({
            notesByClipId: { 'clip-anchored-earlier': [], 'clip-later-after-anchored': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-anchored-earlier': [{ id: 'pb-anchored', value: -4096, beat: 1.5, channel: 0 }],
            },
        });
        const originalMidi = structuredClone(midiStore.value!);
        const lane = seedLane(
            [
                {
                    id: 'take-later-after-anchored',
                    clipId: 'clip-later-after-anchored',
                    startBeat: 9,
                    endBeat: 13,
                    midiSource: {
                        sourceClipId: 'clip-orig',
                        rows: {
                            notes: {
                                present: true,
                                value: [
                                    {
                                        id: 'n-cross-9',
                                        pitch: 60,
                                        startBeat: 4,
                                        duration: 7,
                                        velocity: 100,
                                        pitchBend: 2000,
                                        channel: 0,
                                    },
                                ],
                            },
                            controlChanges: { present: false, value: [] },
                            pitchBends: { present: false, value: [] },
                        },
                        sourceEntryBeat: 9,
                        sourceEndBeat: 13,
                        phaseHeadBeat: 9,
                        passLengthBeats: 4,
                        readStartBeat: 9,
                    },
                },
            ],
            [{ startBeat: 9, endBeat: 13, takeId: 'take-later-after-anchored' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(false);
        expect(liveClips()).toEqual([anchoredEarlierClip, laterClip]);
        expect(midiStore.value).toEqual(originalMidi);
        expect(laneIds()).toEqual([lane.id]);
        expect(undoDepth()).toBe(0);
    });

    it('preserves non-dyadic closing pedal lifts within same-beat tolerance across pre-flatten and flatten', () => {
        const clip = ClipDummy.create({
            id: 'clip-nondyadic-lift',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0.2,
            endBeat: 4.2,
        });
        seedTrack([clip], 'midi');
        midiStore.set(EMPTY_MIDI);
        const nonDyadicLiftSource = {
            sourceClipId: 'clip-orig',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'n-1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 4.1, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 4.1,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
            readEndBeat: 4.1,
        };
        seedLane(
            [
                {
                    id: 'take-nondyadic-lift',
                    clipId: 'clip-nondyadic-lift',
                    startBeat: 0.2,
                    endBeat: 4.2,
                    midiSource: nonDyadicLiftSource,
                },
            ],
            [{ startBeat: 0.2, endBeat: 4.2, takeId: 'take-nondyadic-lift' }]
        );

        const preWindow = projectFrozenMidiTakeWindow({
            source: nonDyadicLiftSource,
            fragment: { startBeat: 0.2, endBeat: 4.2 },
            absoluteOccurrenceIndex: 0,
            fromBeat: 0.2,
            toBeat: 4.2,
        });
        expect(preWindow).not.toBeNull();
        expect(preWindow!.closingControlChanges).toEqual([
            { id: 'cc-lift', controller: 64, value: 0, channel: 0, beat: 4.2 },
        ]);
        const expectedCcs = [...preWindow!.controlChanges, ...preWindow!.closingControlChanges].map(
            ({ controller, value, channel }) => ({
                controller,
                value,
                channel,
            })
        );
        expect(expectedCcs).toEqual([
            { controller: 64, value: 127, channel: 0 },
            { controller: 64, value: 0, channel: 0 },
        ]);

        expect(flattenComp(TRACK_ID)).toBe(true);
        const flattened = liveClips()[0]!;
        const postCcs = projectClipControllerEvents({
            controlChanges: midiStore.value!.ccByClipId[flattened.id] ?? [],
            clip: {
                startBeat: flattened.startBeat,
                endBeat: flattened.endBeat,
                midiOffsetBeats: flattened.midiOffsetBeats,
            },
            fromBeat: Number.NEGATIVE_INFINITY,
            toBeat: flattened.endBeat,
        });
        expect(postCcs.map(({ controller, value, channel }) => ({ controller, value, channel }))).toEqual(expectedCcs);
    });

    it('preserves closing-line parity across collapsed partial repeats, dropped overshoot repeats, non-dyadic unbounded takes, and pre-readEnd last repeats', () => {
        // 1. Collapsed partial last repeat with carried pedal lift -> refuses flatten without mutating state.
        const collapsedClip = ClipDummy.create({
            id: 'clip-collapsed-lift',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 6,
            loopEnabled: true,
            loopLength: 4,
        });
        seedTrack([collapsedClip], 'midi');
        midiStore.set(EMPTY_MIDI);
        const collapsedSource = {
            sourceClipId: 'clip-orig-collapsed',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'n-1', pitch: 60, startBeat: 2.5, duration: 1, velocity: 100 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-lift', controller: 64, value: 0, beat: 0.5, channel: 0 },
                        { id: 'cc-press', controller: 64, value: 127, beat: 3, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
        };
        const collapsedLane = seedLane(
            [
                {
                    id: 'take-collapsed',
                    clipId: 'clip-collapsed-lift',
                    startBeat: 0,
                    endBeat: 6,
                    midiSource: collapsedSource,
                },
            ],
            [{ startBeat: 0, endBeat: 6, takeId: 'take-collapsed' }]
        );
        expect(flattenComp(TRACK_ID)).toBe(false);
        expect(laneIds()).toEqual([collapsedLane.id]);

        // 2. Dropped trailing float-overshoot repeat [0, 8 + 5e-10) -> filters cc-lift at 4.
        const overshootClip = ClipDummy.create({
            id: 'clip-overshoot-lift',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 8 + 5e-10,
            loopEnabled: true,
            loopLength: 4,
        });
        seedTrack([overshootClip], 'midi');
        midiStore.set(EMPTY_MIDI);
        const overshootSource = {
            sourceClipId: 'clip-orig-overshoot',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'n-1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 4, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        seedLane(
            [
                {
                    id: 'take-overshoot',
                    clipId: 'clip-overshoot-lift',
                    startBeat: 0,
                    endBeat: 8 + 5e-10,
                    midiSource: overshootSource,
                },
            ],
            [{ startBeat: 0, endBeat: 8 + 5e-10, takeId: 'take-overshoot' }]
        );
        expect(flattenComp(TRACK_ID)).toBe(true);
        const flattenedOvershoot = liveClips()[0]!;
        const postOvershootCcs = projectClipControllerEvents({
            controlChanges: midiStore.value!.ccByClipId[flattenedOvershoot.id] ?? [],
            clip: {
                startBeat: flattenedOvershoot.startBeat,
                endBeat: flattenedOvershoot.endBeat,
                midiOffsetBeats: flattenedOvershoot.midiOffsetBeats,
                loopEnabled: flattenedOvershoot.loopEnabled,
                loopLength: flattenedOvershoot.loopLength,
            },
            fromBeat: Number.NEGATIVE_INFINITY,
            toBeat: flattenedOvershoot.endBeat,
        });
        expect(postOvershootCcs.map(({ controller, value, beat }) => ({ controller, value, beat }))).toEqual([
            { controller: 64, value: 127, beat: 1 },
            { controller: 64, value: 127, beat: 5 },
        ]);

        // 3. Non-dyadic unbounded take [1, 11/3) — filters cc-lift at 3 to match pre-flatten.
        const nonDyadicClip = ClipDummy.create({
            id: 'clip-nondyadic-unbounded',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 1,
            endBeat: 11 / 3,
        });
        seedTrack([nonDyadicClip], 'midi');
        midiStore.set(EMPTY_MIDI);
        const nonDyadicSource = {
            sourceClipId: 'clip-orig-nondyadic-unbounded',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'n-1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 3, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 1 / 3,
            sourceEndBeat: 10 / 3,
            phaseHeadBeat: 1,
            passLengthBeats: 4,
        };
        seedLane(
            [
                {
                    id: 'take-nondyadic-unbounded',
                    clipId: 'clip-nondyadic-unbounded',
                    startBeat: 1,
                    endBeat: 11 / 3,
                    midiSource: nonDyadicSource,
                },
            ],
            [{ startBeat: 1, endBeat: 11 / 3, takeId: 'take-nondyadic-unbounded' }]
        );
        const preNonDyadic = projectFrozenMidiTakeWindow({
            source: nonDyadicSource,
            fragment: { startBeat: 1, endBeat: 11 / 3 },
            absoluteOccurrenceIndex: 0,
            fromBeat: 1,
            toBeat: 11 / 3,
        });
        expect(preNonDyadic).not.toBeNull();
        expect(preNonDyadic!.closingControlChanges).toEqual([
            { id: 'cc-lift', controller: 64, value: 0, channel: 0, beat: 11 / 3 },
        ]);
        expect(flattenComp(TRACK_ID)).toBe(true);
        const flattenedNonDyadic = liveClips()[0]!;
        const postNonDyadicCcs = projectClipControllerEvents({
            controlChanges: midiStore.value!.ccByClipId[flattenedNonDyadic.id] ?? [],
            clip: {
                startBeat: flattenedNonDyadic.startBeat,
                endBeat: flattenedNonDyadic.endBeat,
                midiOffsetBeats: flattenedNonDyadic.midiOffsetBeats,
            },
            fromBeat: Number.NEGATIVE_INFINITY,
            toBeat: flattenedNonDyadic.endBeat,
        });
        expect(postNonDyadicCcs.map(({ controller, value, channel }) => ({ controller, value, channel }))).toEqual([
            { controller: 64, value: 127, channel: 0 },
            { controller: 64, value: 0, channel: 0 },
        ]);

        // 4. Defect 5: lastRepeat ends before readEndBeat (3 < 3.5) -> flattens cleanly and drops cc-lift at 3.5.
        const preReadEndClip = ClipDummy.create({
            id: 'clip-pre-readend',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 7,
            loopEnabled: true,
            loopLength: 4,
        });
        seedTrack([preReadEndClip], 'midi');
        midiStore.set(EMPTY_MIDI);
        const preReadEndSource = {
            sourceClipId: 'clip-orig-pre-readend',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'n-1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 3.5, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 3.5,
        };
        seedLane(
            [
                {
                    id: 'take-pre-readend',
                    clipId: 'clip-pre-readend',
                    startBeat: 0,
                    endBeat: 7,
                    midiSource: preReadEndSource,
                },
            ],
            [{ startBeat: 0, endBeat: 7, takeId: 'take-pre-readend' }]
        );
        expect(flattenComp(TRACK_ID)).toBe(true);
        const flattenedPreReadEnd = liveClips()[0]!;
        const postPreReadEndCcs = projectClipControllerEvents({
            controlChanges: midiStore.value!.ccByClipId[flattenedPreReadEnd.id] ?? [],
            clip: {
                startBeat: flattenedPreReadEnd.startBeat,
                endBeat: flattenedPreReadEnd.endBeat,
                midiOffsetBeats: flattenedPreReadEnd.midiOffsetBeats,
                loopEnabled: flattenedPreReadEnd.loopEnabled,
                loopLength: flattenedPreReadEnd.loopLength,
            },
            fromBeat: Number.NEGATIVE_INFINITY,
            toBeat: flattenedPreReadEnd.endBeat,
        });
        expect(postPreReadEndCcs.map(({ controller, value, beat }) => ({ controller, value, beat }))).toEqual([
            { controller: 64, value: 127, beat: 1 },
            { controller: 64, value: 127, beat: 5 },
        ]);
    });

    it('flattens near-onset expression pitchBend frozen takes without false refusal and anchors closing lifts on lastVisibleEnd', () => {
        // 1. Near-onset expression pitchBend within SAME_BEAT_TOLERANCE must flatten cleanly (no false refusal).
        const nearOnsetClip = ClipDummy.create({
            id: 'clip-near-onset',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 4,
        });
        seedTrack([nearOnsetClip], 'midi');
        midiStore.set(EMPTY_MIDI);
        const nearOnsetSource = {
            sourceClipId: 'clip-orig-near-onset',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            id: 'n-near',
                            pitch: 60,
                            startBeat: 2,
                            duration: 1,
                            velocity: 100,
                            channel: 0,
                            expression: { pitchBend: [{ offsetBeats: 5e-10, value: 2000 }] },
                        },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-1', value: 4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        seedLane(
            [
                {
                    id: 'take-near-onset',
                    clipId: 'clip-near-onset',
                    startBeat: 0,
                    endBeat: 4,
                    midiSource: nearOnsetSource,
                },
            ],
            [{ startBeat: 0, endBeat: 4, takeId: 'take-near-onset' }]
        );
        expect(flattenComp(TRACK_ID)).toBe(true);
        const flattenedNear = liveClips()[0]!;
        expect(midiStore.value!.notesByClipId[flattenedNear.id]).toMatchObject([
            { pitch: 60, startBeat: 2, expression: { pitchBend: [{ offsetBeats: 5e-10, value: 2000 }] } },
        ]);
        expect(midiStore.value!.pitchBendByClipId[flattenedNear.id]).toMatchObject([{ value: 4096, beat: 1 }]);

        // 2. Closing lift at 4 + 5e-10 with readEndBeat = 4 + 1.5e-9 survives flatten at closing line 4.
        const anchorClip = ClipDummy.create({
            id: 'clip-anchor-keep',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 4,
        });
        seedTrack([anchorClip], 'midi');
        midiStore.set(EMPTY_MIDI);
        const anchorKeepSource = {
            sourceClipId: 'clip-orig-anchor-keep',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'n-1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 4 + 5e-10, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 0.5,
            readEndBeat: 4 + 1.5e-9,
        };
        seedLane(
            [{ id: 'take-anchor', clipId: 'clip-anchor-keep', startBeat: 0, endBeat: 4, midiSource: anchorKeepSource }],
            [{ startBeat: 0, endBeat: 4, takeId: 'take-anchor' }]
        );
        expect(flattenComp(TRACK_ID)).toBe(true);
        const flattenedAnchor = liveClips()[0]!;
        const postAnchorCcs = projectClipControllerEvents({
            controlChanges: midiStore.value!.ccByClipId[flattenedAnchor.id] ?? [],
            clip: {
                startBeat: flattenedAnchor.startBeat,
                endBeat: flattenedAnchor.endBeat,
                midiOffsetBeats: flattenedAnchor.midiOffsetBeats,
            },
            fromBeat: Number.NEGATIVE_INFINITY,
            toBeat: flattenedAnchor.endBeat,
        });
        expect(
            postAnchorCcs.map(({ controller, value, beat, closesClip }) => ({ controller, value, beat, closesClip }))
        ).toEqual([
            { controller: 64, value: 127, beat: 1, closesClip: false },
            { controller: 64, value: 0, beat: 4, closesClip: true },
        ]);
    });

    it('flattens an audio comp clip carrying non-finite MIDI fields without applying MIDI loop validation', () => {
        const audioClip = ClipDummy.create({
            id: 'audio-nonfinite-loop',
            trackId: TRACK_ID,
            type: 'audio',
            startBeat: 0,
            endBeat: 4,
            midiOffsetBeats: Number.NaN,
            loopEnabled: true,
            loopLength: Number.POSITIVE_INFINITY,
            loopOriginBeat: Number.NaN,
        });
        seedTrack([audioClip], 'audio');
        seedLane(
            [{ id: 'take-audio-nonfinite-loop', clipId: audioClip.id, startBeat: 0, endBeat: 4 }],
            [{ startBeat: 0, endBeat: 4, takeId: 'take-audio-nonfinite-loop' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);
        const clips = liveClips();
        expect(clips).toHaveLength(1);
        expect(clips[0]).toMatchObject({
            type: 'audio',
            startBeat: 0,
            endBeat: 4,
        });
    });

    it('flattens MIDI comp clips carrying non-positive loopLength or inactive loop fields without false refusal', () => {
        // 1. MIDI clip with loopEnabled: false and inactive non-finite loopLength / loopOriginBeat
        const unloopedInactiveClip = ClipDummy.create({
            id: 'midi-unlooped-inactive-loop',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 4,
            loopEnabled: false,
            loopLength: Number.POSITIVE_INFINITY,
            loopOriginBeat: Number.NaN,
        });
        seedTrack([unloopedInactiveClip], 'midi');
        midiStore.set({
            notesByClipId: {
                [unloopedInactiveClip.id]: [{ id: 'n-unlooped', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        seedLane(
            [{ id: 'take-unlooped-inactive', clipId: unloopedInactiveClip.id, startBeat: 0, endBeat: 4 }],
            [{ startBeat: 0, endBeat: 4, takeId: 'take-unlooped-inactive' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);
        const unloopedFragments = liveClips();
        expect(unloopedFragments).toHaveLength(1);
        expect(midiStore.value!.notesByClipId[unloopedFragments[0]!.id]).toMatchObject([
            { pitch: 60, startBeat: 1, duration: 1 },
        ]);

        // 2. MIDI clip with loopEnabled: true and loopLength: 0 (treated as unconfigured loop length)
        const loopedZeroClip = ClipDummy.create({
            id: 'midi-looped-loop0',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 4,
            loopEnabled: true,
            loopLength: 0,
        });
        seedTrack([loopedZeroClip], 'midi');
        midiStore.set({
            notesByClipId: {
                [loopedZeroClip.id]: [{ id: 'n-loop0', pitch: 64, startBeat: 0.5, duration: 1, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        seedLane(
            [{ id: 'take-looped-loop0', clipId: loopedZeroClip.id, startBeat: 0, endBeat: 4 }],
            [{ startBeat: 0, endBeat: 4, takeId: 'take-looped-loop0' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);
        const loopedFragments = liveClips();
        expect(loopedFragments).toHaveLength(1);
        expect(midiStore.value!.notesByClipId[loopedFragments[0]!.id]).toMatchObject([
            { pitch: 64, startBeat: 0.5, duration: 1 },
        ]);

        // 3. Looped MIDI comp clip carrying non-finite loopLength: Infinity
        const infiniteLoopLenClip = ClipDummy.create({
            id: 'midi-looped-inf-len',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 4,
            loopEnabled: true,
            loopLength: Number.POSITIVE_INFINITY,
        });
        seedTrack([infiniteLoopLenClip], 'midi');
        midiStore.set({
            notesByClipId: {
                [infiniteLoopLenClip.id]: [{ id: 'n-inf-len', pitch: 67, startBeat: 1, duration: 1, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        seedLane(
            [{ id: 'take-inf-len', clipId: infiniteLoopLenClip.id, startBeat: 0, endBeat: 4 }],
            [{ startBeat: 0, endBeat: 4, takeId: 'take-inf-len' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);
        const infLenFragments = liveClips();
        expect(infLenFragments).toHaveLength(1);
        expect(midiStore.value!.notesByClipId[infLenFragments[0]!.id]).toMatchObject([
            { pitch: 67, startBeat: 1, duration: 1 },
        ]);

        // 4. Base-gap looped MIDI clip carrying non-finite loopOriginBeat: NaN
        const takeLeadClip = ClipDummy.create({
            id: 'midi-take-lead',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 4,
        });
        const baseGapNanOriginClip = ClipDummy.create({
            id: 'midi-base-gap-nan-origin',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 4,
            endBeat: 8,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: Number.NaN,
        });
        seedTrack([takeLeadClip, baseGapNanOriginClip], 'midi');
        midiStore.set({
            notesByClipId: {
                [takeLeadClip.id]: [{ id: 'n-lead', pitch: 60, startBeat: 0.5, duration: 1, velocity: 100 }],
                [baseGapNanOriginClip.id]: [{ id: 'n-gap', pitch: 72, startBeat: 1, duration: 1, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        seedLane(
            [{ id: 'take-lead', clipId: takeLeadClip.id, startBeat: 0, endBeat: 4 }],
            [{ startBeat: 0, endBeat: 4, takeId: 'take-lead' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);
        const gapFragments = liveClips();
        expect(gapFragments).toHaveLength(2);
        expect(midiStore.value!.notesByClipId[gapFragments[1]!.id]).toMatchObject([
            { pitch: 72, startBeat: 1, duration: 1 },
        ]);

        // 5. Looped MIDI comp clip carrying negative loopLength: -4 (treated as unconfigured loop length)
        const negativeLoopLenClip = ClipDummy.create({
            id: 'midi-looped-neg-len',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0,
            endBeat: 4,
            loopEnabled: true,
            loopLength: -4,
        });
        seedTrack([negativeLoopLenClip], 'midi');
        midiStore.set({
            notesByClipId: {
                [negativeLoopLenClip.id]: [{ id: 'n-neg-len', pitch: 69, startBeat: 0.5, duration: 1, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        seedLane(
            [{ id: 'take-neg-len', clipId: negativeLoopLenClip.id, startBeat: 0, endBeat: 4 }],
            [{ startBeat: 0, endBeat: 4, takeId: 'take-neg-len' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);
        const negLenFragments = liveClips();
        expect(negLenFragments).toHaveLength(1);
        expect(midiStore.value!.notesByClipId[negLenFragments[0]!.id]).toMatchObject([
            { pitch: 69, startBeat: 0.5, duration: 1 },
        ]);
    });

    it('flattens (1e-12, 1e-9] trailing repeats losslessly with matching pre/post controls and notes alongside [0.3, 0.9) decimal loops', () => {
        const trailingSubToleranceClip = ClipDummy.create({
            id: 'midi-trailing-phantom-host',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0.3,
            endBeat: 0.9 + 5e-10,
            loopEnabled: true,
            loopLength: 0.3,
        });
        const trailingMidiSource = {
            sourceClipId: trailingSubToleranceClip.id,
            sourceEntryBeat: 0.2,
            sourceEndBeat: 0.5,
            phaseHeadBeat: 0.5,
            passLengthBeats: 0.3,
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.1, velocity: 100 }],
                },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-carry', controller: 64, value: 127, beat: 0, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
        };
        const trailingPreNotes = [0, 1, 2].flatMap(
            (occurrence) =>
                projectFrozenMidiTakeWindow({
                    source: trailingMidiSource,
                    fragment: {
                        startBeat: 0.3,
                        endBeat: 0.9 + 5e-10,
                        loopEnabled: true,
                        loopLength: 0.3,
                    },
                    absoluteOccurrenceIndex: occurrence,
                    fromBeat: 0.3,
                    toBeat: 0.9 + 5e-10,
                })?.notes ?? []
        );
        expect(trailingPreNotes).toHaveLength(3);

        seedTrack([trailingSubToleranceClip], 'midi');
        midiStore.set({
            notesByClipId: { [trailingSubToleranceClip.id]: [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        seedLane(
            [
                {
                    id: 'take-trailing-phantom',
                    clipId: trailingSubToleranceClip.id,
                    startBeat: 0.3,
                    endBeat: 0.9 + 5e-10,
                    midiSource: trailingMidiSource,
                },
            ],
            [{ startBeat: 0.3, endBeat: 0.9 + 5e-10, takeId: 'take-trailing-phantom' }]
        );

        expect(flattenComp(TRACK_ID)).toBe(true);
        const flattenedTrailing = liveClips()[0]!;
        const postTrailingCcs = projectClipControllerEvents({
            controlChanges: midiStore.value!.ccByClipId[flattenedTrailing.id] ?? [],
            clip: {
                startBeat: flattenedTrailing.startBeat,
                endBeat: flattenedTrailing.endBeat,
                midiOffsetBeats: flattenedTrailing.midiOffsetBeats,
                loopEnabled: flattenedTrailing.loopEnabled,
                loopLength: flattenedTrailing.loopLength,
            },
            fromBeat: flattenedTrailing.startBeat,
            toBeat: flattenedTrailing.endBeat,
        });
        expect(postTrailingCcs.map((event) => event.beat)).toEqual([0.3, 0.6, 0.3 + 2 * 0.3]);
        const postTrailingPlayback = projectMidiClipPlayback({
            notes: midiStore.value!.notesByClipId[flattenedTrailing.id] ?? [],
            controlChanges: midiStore.value!.ccByClipId[flattenedTrailing.id] ?? [],
            clip: {
                id: flattenedTrailing.id,
                startBeat: flattenedTrailing.startBeat,
                endBeat: flattenedTrailing.endBeat,
                midiOffsetBeats: flattenedTrailing.midiOffsetBeats,
                loopEnabled: flattenedTrailing.loopEnabled,
                loopLength: flattenedTrailing.loopLength,
            },
        });
        const roundNotes = (rows: readonly { startBeat: number; duration: number }[]) =>
            rows.map(({ startBeat, duration }) => ({
                startBeat: Number(startBeat.toFixed(12)),
                duration: Number(duration.toFixed(12)),
            }));
        expect(roundNotes(postTrailingPlayback.notes)).toEqual(roundNotes(trailingPreNotes));

        const exactHostClip = ClipDummy.create({
            id: 'midi-trailing-exact-host',
            trackId: TRACK_ID,
            type: 'midi',
            startBeat: 0.3,
            endBeat: 0.9,
            loopEnabled: true,
            loopLength: 0.3,
        });
        seedTrack([exactHostClip], 'midi');
        midiStore.set({
            notesByClipId: { [exactHostClip.id]: [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        seedLane(
            [
                {
                    id: 'take-trailing-exact',
                    clipId: exactHostClip.id,
                    startBeat: 0.3,
                    endBeat: 0.9,
                    midiSource: {
                        sourceClipId: exactHostClip.id,
                        sourceEntryBeat: 0.2,
                        sourceEndBeat: 0.5,
                        phaseHeadBeat: 0.5,
                        passLengthBeats: 0.3,
                        rows: {
                            notes: {
                                present: true,
                                value: [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.1, velocity: 100 }],
                            },
                            controlChanges: { present: false, value: [] },
                            pitchBends: { present: false, value: [] },
                        },
                    },
                },
            ],
            [{ startBeat: 0.3, endBeat: 0.9, takeId: 'take-trailing-exact' }]
        );
        expect(flattenComp(TRACK_ID)).toBe(true);
        const flattenedExact = liveClips()[0]!;
        expect(midiStore.value!.notesByClipId[flattenedExact.id]).toMatchObject([
            { pitch: 60, startBeat: 0, duration: 0.1 },
        ]);
        const postExactPlayback = projectMidiClipPlayback({
            notes: midiStore.value!.notesByClipId[flattenedExact.id] ?? [],
            controlChanges: midiStore.value!.ccByClipId[flattenedExact.id] ?? [],
            clip: {
                id: flattenedExact.id,
                startBeat: flattenedExact.startBeat,
                endBeat: flattenedExact.endBeat,
                midiOffsetBeats: flattenedExact.midiOffsetBeats,
                loopEnabled: flattenedExact.loopEnabled,
                loopLength: flattenedExact.loopLength,
            },
        });
        expect(postExactPlayback.notes.map((n) => n.startBeat)).toEqual([0.3, 0.6]);
    });
});
