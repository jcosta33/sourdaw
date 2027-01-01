import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { addClip, createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, redo, undo } from '#/modules/Command/useCases';

import { chordTrackStore, defaultChordTrackState } from '../../stores/chordTrackStore';
import { defaultGrooveTemplateState, grooveTemplateStore } from '../../stores/grooveTemplateStore';
import { midiStore } from '../../stores/midiStore';
import { getChordTrackHandlers } from '../../useCases/getChordTrackHandlers';
import { getMidiGrooveHandlers } from '../../useCases/getMidiGrooveHandlers';
import { getMidiNoteTransformHandlers } from '../../useCases/getMidiNoteTransformHandlers';
import { getWebMidiInputHandlers } from '../../useCases/getWebMidiInputHandlers';
import { handleAppendOverdubControllers } from '../overdubControllers/handleAppendOverdubControllers';
import { handleRemoveOverdubControllers } from '../overdubControllers/handleRemoveOverdubControllers';

const TRACK_ID = 't-int';
const CLIP_ID = 'c-int';

function registerAllMidiHandlers(): void {
    registerHandlerMap(getMidiNoteTransformHandlers());
    registerHandlerMap(getMidiGrooveHandlers());
    registerHandlerMap(getWebMidiInputHandlers());
    registerHandlerMap(getChordTrackHandlers());
}

describe('MIDI conflict guards — integration', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        clearHandlerRegistry();
        registerAllMidiHandlers();
        clearUndoHistory();
        grooveTemplateStore.set(structuredClone(defaultGrooveTemplateState));
        chordTrackStore.set(structuredClone(defaultChordTrackState));
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [createTrack({ id: TRACK_ID, name: 'MIDI', kind: 'midi' })],
        });
        addClip({ id: CLIP_ID, trackId: TRACK_ID, startBeat: 0, endBeat: 4, name: 'Clip', type: 'midi' });
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
    });

    it('flags all 27 conflict-capable MIDI handlers and leaves only 6 chordTrack forwarders and 2 non-undoable MPE toggles unflagged', () => {
        const allHandlers = {
            ...getMidiNoteTransformHandlers(),
            ...getMidiGrooveHandlers(),
            ...getWebMidiInputHandlers(),
            ...getChordTrackHandlers(),
        };
        const entries = Object.entries(allHandlers);
        expect(entries).toHaveLength(35);

        const flaggedEntries = entries.filter(([, handler]) => handler.canReportConflict);
        const flagged = flaggedEntries.map(([name]) => name).sort();
        const unflaggedEntries = entries.filter(([, handler]) => !handler.canReportConflict);
        const unflagged = unflaggedEntries.map(([name]) => name).sort();

        expect(flagged).toHaveLength(27);
        expect(unflagged).toEqual(
            [
                'clearChordTrack',
                'disableMpe',
                'enableMpe',
                'moveChordEvent',
                'removeChordEvent',
                'toggleChordTrack',
                'updateChordEvent',
                'addChordEvent',
            ].sort()
        );
    });

    it('refuses diverged MIDI note undo without overwriting peer edits and steps over onto a clean edit beneath', async () => {
        await executeAppAction({
            type: 'addNotes',
            payload: { clipId: CLIP_ID, notes: [{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }] },
        });
        await executeAppAction({
            type: 'addChordEvent',
            payload: { beat: 0, root: 0, quality: 'major', duration: 4, eventId: 'under-note' },
        });
        await executeAppAction({ type: 'transposeNotes', payload: { clipId: CLIP_ID, semitones: 2 } });
        midiStore.set({
            ...midiStore.value!,
            notesByClipId: {
                [CLIP_ID]: [{ id: 'n1', pitch: 72, startBeat: 0, duration: 1, velocity: 100, probability: 1 }],
            },
        });

        await undo();

        expect(midiStore.value?.notesByClipId[CLIP_ID]?.[0]?.pitch).toBe(72);
        expect(chordTrackStore.value?.events).toEqual([]);
        expect(undoStore.value?.past).toHaveLength(2);
        expect(undoStore.value?.future).toHaveLength(1);
    });

    it('refuses diverged chord track undo and redo through restoreChordTrackState while preserving history stacks', async () => {
        await executeAppAction({
            type: 'createGrooveTemplate',
            payload: {
                id: 'under-chord-groove',
                name: 'Under Chord Groove',
                subdivision: '1/16',
                slots: [{ index: 1, timingOffset: 0.1, dynamicsOffset: 0 }],
                provenance: { type: 'user', sourceId: 'under' },
            },
        });
        await executeAppAction({
            type: 'addChordEvent',
            payload: { beat: 0, root: 0, quality: 'major', duration: 4, eventId: 'ch-1' },
        });
        chordTrackStore.set({
            enabled: true,
            events: [{ id: 'ch-peer', beat: 4, root: 7, quality: 'major', duration: 4 }],
        });

        await undo();
        expect(chordTrackStore.value?.events.map((event) => event.id)).toEqual(['ch-peer']);
        expect(grooveTemplateStore.value?.templates.some((template) => template.id === 'under-chord-groove')).toBe(
            false
        );
        expect(undoStore.value?.past).toHaveLength(1);

        await executeAppAction({
            type: 'addChordEvent',
            payload: { beat: 8, root: 5, quality: 'minor', duration: 2, eventId: 'ch-2' },
        });
        await undo({ stepOverConflicts: false });
        const pastBeforeRefusedRedo = structuredClone(undoStore.value?.past);
        const futureBeforeRefusedRedo = structuredClone(undoStore.value?.future);
        chordTrackStore.set({
            enabled: true,
            events: [{ id: 'ch-peer-2', beat: 12, root: 2, quality: 'major', duration: 2 }],
        });

        await redo({ stepOverConflicts: false });

        expect(chordTrackStore.value?.events.map((event) => event.id)).toEqual(['ch-peer-2']);
        expect(undoStore.value?.past).toEqual(pastBeforeRefusedRedo);
        expect(undoStore.value?.future).toEqual(futureBeforeRefusedRedo);
    });

    it('refuses overdub controller mutations on locked clips, frozen tracks, and diverged row IDs (cc, notes, pitchBend), and steps over on undo', async () => {
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [createTrack({ id: TRACK_ID, name: 'MIDI', kind: 'midi' })],
        });
        addClip({
            id: 'c-lock',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 4,
            name: 'Locked',
            type: 'midi',
            locked: true,
        });
        addClip({ id: 'c-od', trackId: TRACK_ID, startBeat: 4, endBeat: 8, name: 'Overdub', type: 'midi' });
        midiStore.set({
            notesByClipId: {
                'c-od': [{ id: 'n-existing', pitch: 60, startBeat: 0, duration: 0.5, velocity: 100, probability: 1 }],
            },
            ccByClipId: {
                'c-lock': [{ id: 'cc-existing', controller: 1, value: 64, beat: 0, channel: 0 }],
                'c-od': [{ id: 'cc-od-existing', controller: 1, value: 64, beat: 0, channel: 0 }],
            },
            pitchBendByClipId: {
                'c-od': [{ id: 'pb-existing', value: 0, beat: 0, channel: 0 }],
            },
        });

        expect(
            handleAppendOverdubControllers.execute({
                type: 'appendOverdubControllers',
                payload: {
                    clips: [
                        {
                            clipId: 'c-lock',
                            cc: [{ id: 'cc-new', controller: 1, value: 80, beat: 1, channel: 0 }],
                            pitchBend: [],
                        },
                    ],
                },
            })
        ).toEqual(expect.objectContaining({ status: 'conflict' }));
        expect(
            handleRemoveOverdubControllers.execute({
                type: 'removeOverdubControllers',
                payload: {
                    clips: [
                        {
                            clipId: 'c-lock',
                            ccIds: ['cc-existing'],
                            pitchBendIds: [],
                            ccListExisted: true,
                            pitchBendListExisted: false,
                        },
                    ],
                },
            })
        ).toEqual(expect.objectContaining({ status: 'conflict' }));
        expect(midiStore.value?.ccByClipId['c-lock']).toEqual([
            { id: 'cc-existing', controller: 1, value: 64, beat: 0, channel: 0 },
        ]);

        // Diverged row IDs across notes, cc, and pitchBend refuse without mutation.
        const beforeDiverged = structuredClone(midiStore.value);
        expect(
            handleAppendOverdubControllers.execute({
                type: 'appendOverdubControllers',
                payload: {
                    clips: [
                        {
                            clipId: 'c-od',
                            notes: [{ id: 'n-existing', pitch: 72, startBeat: 0, duration: 0.5, velocity: 100 }],
                            cc: [],
                            pitchBend: [],
                        },
                    ],
                },
            })
        ).toEqual(expect.objectContaining({ status: 'conflict' }));
        expect(
            handleAppendOverdubControllers.execute({
                type: 'appendOverdubControllers',
                payload: {
                    clips: [
                        {
                            clipId: 'c-od',
                            cc: [{ id: 'cc-od-existing', controller: 1, value: 99, beat: 0, channel: 0 }],
                            pitchBend: [],
                        },
                    ],
                },
            })
        ).toEqual(expect.objectContaining({ status: 'conflict' }));
        expect(
            handleAppendOverdubControllers.execute({
                type: 'appendOverdubControllers',
                payload: {
                    clips: [
                        {
                            clipId: 'c-od',
                            cc: [],
                            pitchBend: [{ id: 'pb-existing', value: 4096, beat: 0, channel: 0 }],
                        },
                    ],
                },
            })
        ).toEqual(expect.objectContaining({ status: 'conflict' }));
        expect(midiStore.value).toEqual(beforeDiverged);

        // Step-over when an overdubbed clip is locked after recording.
        await executeAppAction({
            type: 'addChordEvent',
            payload: { beat: 0, root: 0, quality: 'major', duration: 4, eventId: 'under-od' },
        });
        await executeAppAction({
            type: 'appendOverdubControllers',
            payload: {
                clips: [
                    {
                        clipId: 'c-od',
                        cc: [{ id: 'cc-od-1', controller: 1, value: 90, beat: 1, channel: 0 }],
                        pitchBend: [],
                    },
                ],
            },
        });
        setTrackStoreState({
            ...defaultTrackState,
            tracks: trackStore.value!.tracks.map((track) => ({
                ...track,
                clips: track.clips.map((clip) => (clip.id === 'c-od' ? { ...clip, locked: true } : clip)),
            })),
        });
        await undo();
        expect(midiStore.value?.ccByClipId['c-od']).toContainEqual({
            id: 'cc-od-1',
            controller: 1,
            value: 90,
            beat: 1,
            channel: 0,
        });
        expect(chordTrackStore.value?.events).toEqual([]);

        setTrackStoreState({
            ...defaultTrackState,
            tracks: [{ ...createTrack({ id: 't-frz', name: 'Frozen', kind: 'midi' }), frozen: true }],
        });
        addClip({ id: 'c-frz', trackId: 't-frz', startBeat: 0, endBeat: 4, name: 'Clip', type: 'midi' });
        expect(
            handleAppendOverdubControllers.execute({
                type: 'appendOverdubControllers',
                payload: {
                    clips: [
                        {
                            clipId: 'c-frz',
                            cc: [{ id: 'cc-frz', controller: 1, value: 80, beat: 1, channel: 0 }],
                            pitchBend: [],
                        },
                    ],
                },
            })
        ).toEqual(expect.objectContaining({ status: 'conflict' }));
        expect(trackStore.value?.tracks[0]?.frozen).toBe(true);
    });
});
