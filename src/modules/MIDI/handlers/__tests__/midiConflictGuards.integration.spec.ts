import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { addClip, createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, executeAppActionBatch, redo, undo } from '#/modules/Command/useCases';

import { chordTrackStore, defaultChordTrackState } from '../../stores/chordTrackStore';
import { defaultGrooveTemplateState, grooveTemplateStore } from '../../stores/grooveTemplateStore';
import { midiStore } from '../../stores/midiStore';
import { getChordTrackHandlers } from '../../useCases/getChordTrackHandlers';
import { getMidiGrooveHandlers } from '../../useCases/getMidiGrooveHandlers';
import { getMidiNoteTransformHandlers } from '../../useCases/getMidiNoteTransformHandlers';
import { getWebMidiInputHandlers } from '../../useCases/getWebMidiInputHandlers';
import { assignGrooveTemplate } from '../../useCases/grooveTemplates/assignGrooveTemplate';
import { createGrooveTemplate } from '../../useCases/grooveTemplates/createGrooveTemplate';
import { deleteGrooveTemplate } from '../../useCases/grooveTemplates/deleteGrooveTemplate';
import { renameGrooveTemplate } from '../../useCases/grooveTemplates/renameGrooveTemplate';
import { handleApplyGroove } from '../groove/handleApplyGroove';
import { handleCreateGrooveTemplate } from '../groove/handleCreateGrooveTemplate';
import { handleDeleteGrooveTemplate } from '../groove/handleDeleteGrooveTemplate';
import { handleRenameGrooveTemplate } from '../groove/handleRenameGrooveTemplate';
import { handleRestoreDeletedGrooveTemplate } from '../groove/handleRestoreDeletedGrooveTemplate';
import { handleRestoreGrooveAssignment } from '../groove/handleRestoreGrooveAssignment';
import { handleRestoreGrooveTemplateName } from '../groove/handleRestoreGrooveTemplateName';
import { isApplyGrooveSessionEntry } from '../groove/validateApplyGrooveCommand';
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
        // Simulate peer edit on the clip so transposeNotes conflicts and undo steps onto addChordEvent.
        midiStore.set({
            ...midiStore.value!,
            notesByClipId: {
                [CLIP_ID]: [{ id: 'n1', pitch: 72, startBeat: 0, duration: 1, velocity: 100, probability: 1 }],
            },
        });

        await undo();

        expect(midiStore.value?.notesByClipId[CLIP_ID]?.[0]?.pitch).toBe(72);
        // Clean chord event directly beneath was stepped onto and undone.
        expect(chordTrackStore.value?.events).toEqual([]);
        expect(undoStore.value?.past).toHaveLength(2);
        expect(undoStore.value?.future).toHaveLength(1);
    });

    it('refuses diverged chord track undo and redo through restoreChordTrackState and steps over', async () => {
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

        // Redo path also refuses diverged chord track state without overwriting peer edits.
        await executeAppAction({
            type: 'addChordEvent',
            payload: { beat: 8, root: 5, quality: 'minor', duration: 2, eventId: 'ch-2' },
        });
        await undo({ stepOverConflicts: false });
        chordTrackStore.set({
            enabled: true,
            events: [{ id: 'ch-peer-2', beat: 12, root: 2, quality: 'major', duration: 2 }],
        });
        await redo({ stepOverConflicts: false });
        expect(chordTrackStore.value?.events.map((event) => event.id)).toEqual(['ch-peer-2']);
    });

    it('returns conflict instead of throwing across groove lifecycle handlers', () => {
        createGrooveTemplate({
            id: 't1',
            name: 'Original',
            subdivision: '1/16',
            slots: [{ index: 1, timingOffset: 0.1, dynamicsOffset: 0 }],
            provenance: { type: 'user', sourceId: 't1' },
        });
        createGrooveTemplate({
            id: 't2',
            name: 'Other',
            subdivision: '1/16',
            slots: [],
            provenance: { type: 'user', sourceId: 't2' },
        });
        assignGrooveTemplate({ consumerType: 'clip', consumerId: CLIP_ID, templateId: 't2', amount: 0.9 });

        expect(
            handleRestoreGrooveAssignment.execute({
                type: 'restoreGrooveAssignment',
                payload: {
                    consumerType: 'clip',
                    consumerId: CLIP_ID,
                    assignment: null,
                    expectedAssignment: { consumerType: 'clip', consumerId: CLIP_ID, templateId: 't1', amount: 0.5 },
                },
            })
        ).toEqual(expect.objectContaining({ status: 'conflict' }));

        renameGrooveTemplate({ templateId: 't1', name: 'Peer' });
        expect(
            handleRestoreGrooveTemplateName.execute({
                type: 'restoreGrooveTemplateName',
                payload: { templateId: 't1', name: 'Original', expectedName: 'Local' },
            })
        ).toEqual(expect.objectContaining({ status: 'conflict' }));
        expect(
            handleRenameGrooveTemplate.execute({
                type: 'renameGrooveTemplate',
                payload: { templateId: 't1', name: 'Next', expectedName: 'Local' },
            })
        ).toEqual(expect.objectContaining({ status: 'conflict' }));

        expect(
            handleCreateGrooveTemplate.execute({
                type: 'createGrooveTemplate',
                payload: {
                    id: 't1',
                    name: 'Conflict',
                    subdivision: '1/16',
                    slots: [{ index: 2, timingOffset: -0.1, dynamicsOffset: 0 }],
                    provenance: { type: 'user', sourceId: 'peer' },
                },
            })
        ).toEqual(expect.objectContaining({ status: 'conflict' }));

        const snapshot = deleteGrooveTemplate('t1');
        if (!snapshot) {
            throw new Error('Expected snapshot');
        }
        createGrooveTemplate({
            id: 't1',
            name: 'Recreated',
            subdivision: '1/16',
            slots: [{ index: 2, timingOffset: -0.2, dynamicsOffset: 0.1 }],
            provenance: { type: 'user', sourceId: 'peer' },
        });
        expect(
            handleRestoreDeletedGrooveTemplate.execute({
                type: 'restoreDeletedGrooveTemplate',
                payload: snapshot,
            })
        ).toEqual(expect.objectContaining({ status: 'conflict' }));
    });

    it('guards plain delete redo with expectedTemplate and expectedAssignments (order-independent)', () => {
        createGrooveTemplate({
            id: 'del-t',
            name: 'Del',
            subdivision: '1/16',
            slots: [],
            provenance: { type: 'user', sourceId: 'del-t' },
        });
        assignGrooveTemplate({ consumerType: 'clip', consumerId: 'a', templateId: 'del-t', amount: 0.5 });
        assignGrooveTemplate({ consumerType: 'clip', consumerId: 'b', templateId: 'del-t', amount: 0.7 });

        const described = handleDeleteGrooveTemplate.describe({
            type: 'deleteGrooveTemplate',
            payload: { templateId: 'del-t' },
        });
        if (described.redoAction?.type !== 'deleteGrooveTemplate') {
            throw new Error('Expected guarded deleteGrooveTemplate redoAction');
        }
        // Reverse assignment order — must NOT false-conflict.
        const originalAssignments = described.redoAction.payload.expectedAssignments ?? [];
        const reversedRedo = {
            type: 'deleteGrooveTemplate' as const,
            payload: {
                ...described.redoAction.payload,
                expectedAssignments: [...originalAssignments].reverse(),
            },
        };
        expect(handleDeleteGrooveTemplate.execute(reversedRedo)).toEqual(
            expect.objectContaining({ status: 'written' })
        );
    });

    it('round-trips batched extractGroove + applyGroove and validates applyGroove session entries with guarded redo', async () => {
        midiStore.set({
            notesByClipId: {
                [CLIP_ID]: [
                    { id: 's1', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100, probability: 1 },
                    { id: 's2', pitch: 60, startBeat: 0.3, duration: 0.25, velocity: 90, probability: 1 },
                    { id: 's3', pitch: 60, startBeat: 0.5, duration: 0.25, velocity: 100, probability: 1 },
                    { id: 's4', pitch: 60, startBeat: 0.8, duration: 0.25, velocity: 90, probability: 1 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        await executeAppActionBatch(
            [
                { type: 'extractGroove', payload: { clipId: CLIP_ID, templateId: 'batch-groove' } },
                { type: 'applyGroove', payload: { clipId: CLIP_ID, grooveId: 'batch-groove', amount: 0.75 } },
            ],
            { groupId: 'extract-and-apply', groupLabel: 'Extract and apply groove' }
        );
        expect(grooveTemplateStore.value?.templates.some((template) => template.id === 'batch-groove')).toBe(true);
        expect(grooveTemplateStore.value?.assignments).toContainEqual({
            consumerType: 'clip',
            consumerId: CLIP_ID,
            templateId: 'batch-groove',
            amount: 0.75,
        });

        await undo();
        expect(grooveTemplateStore.value?.assignments).toEqual([]);
        expect(grooveTemplateStore.value?.templates.some((template) => template.id === 'batch-groove')).toBe(false);

        await redo();
        expect(grooveTemplateStore.value?.templates.some((template) => template.id === 'batch-groove')).toBe(true);
        expect(grooveTemplateStore.value?.assignments).toContainEqual({
            consumerType: 'clip',
            consumerId: CLIP_ID,
            templateId: 'batch-groove',
            amount: 0.75,
        });

        const applyAction = {
            type: 'applyGroove' as const,
            payload: { clipId: CLIP_ID, grooveId: 'batch-groove', amount: 0.5 },
        };
        const described = handleApplyGroove.describe(applyAction);
        expect(
            isApplyGrooveSessionEntry({
                action: applyAction,
                inverseAction: described.inverseAction ?? null,
                redoAction: described.redoAction,
            })
        ).toBe(true);
        expect(
            isApplyGrooveSessionEntry({
                action: applyAction,
                inverseAction: described.inverseAction ?? null,
                redoAction: undefined,
            })
        ).toBe(false);
        expect(
            isApplyGrooveSessionEntry({
                action: {
                    type: 'applyGroove',
                    payload: { ...applyAction.payload, expectedAssignment: null },
                },
                inverseAction: described.inverseAction ?? null,
                redoAction: described.redoAction,
            })
        ).toBe(false);
    });

    it('refuses overdub controller mutations on locked clips, frozen tracks, and diverged row IDs, and steps over on undo', async () => {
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
        midiStore.set({
            notesByClipId: {},
            ccByClipId: { 'c-lock': [{ id: 'cc-existing', controller: 1, value: 64, beat: 0, channel: 0 }] },
            pitchBendByClipId: {},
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

        // Step-over when an overdubbed clip is locked after recording.
        addClip({ id: 'c-od', trackId: TRACK_ID, startBeat: 4, endBeat: 8, name: 'Overdub', type: 'midi' });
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
        expect(midiStore.value?.ccByClipId['c-od']).toEqual([
            { id: 'cc-od-1', controller: 1, value: 90, beat: 1, channel: 0 },
        ]);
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
