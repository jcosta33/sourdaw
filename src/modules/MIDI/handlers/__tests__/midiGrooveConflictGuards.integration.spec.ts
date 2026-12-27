import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { addClip, createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, executeAppActionBatch, redo, undo } from '#/modules/Command/useCases';

import { STRAIGHT_GROOVE_TEMPLATE_ID } from '../../models/GrooveTemplate';
import { defaultGrooveTemplateState, grooveTemplateStore } from '../../stores/grooveTemplateStore';
import { midiStore } from '../../stores/midiStore';
import { getMidiGrooveHandlers } from '../../useCases/getMidiGrooveHandlers';
import { assignGrooveTemplate } from '../../useCases/grooveTemplates/assignGrooveTemplate';
import { createGrooveTemplate } from '../../useCases/grooveTemplates/createGrooveTemplate';
import { deleteGrooveTemplate } from '../../useCases/grooveTemplates/deleteGrooveTemplate';
import { renameGrooveTemplate } from '../../useCases/grooveTemplates/renameGrooveTemplate';
import { handleApplyGroove } from '../groove/handleApplyGroove';
import { handleAssignGrooveTemplate } from '../groove/handleAssignGrooveTemplate';
import { handleCreateGrooveTemplate } from '../groove/handleCreateGrooveTemplate';
import { handleDeleteGrooveTemplate } from '../groove/handleDeleteGrooveTemplate';
import { handleExtractGroove } from '../groove/handleExtractGroove';
import { handleRenameGrooveTemplate } from '../groove/handleRenameGrooveTemplate';
import { handleRestoreDeletedGrooveTemplate } from '../groove/handleRestoreDeletedGrooveTemplate';
import { handleRestoreGrooveAssignment } from '../groove/handleRestoreGrooveAssignment';
import { handleRestoreGrooveTemplateName } from '../groove/handleRestoreGrooveTemplateName';
import { isApplyGrooveSessionEntry } from '../groove/validateApplyGrooveCommand';
import { isExtractGrooveSessionEntry } from '../groove/validateExtractGrooveCommand';

const TRACK_ID = 't-groove-int';
const CLIP_ID = 'c-groove-int';

function seedGroove(id: string, name: string, slotOffset = 0.1): void {
    createGrooveTemplate({
        id,
        name,
        subdivision: '1/16',
        slots: [{ index: 1, timingOffset: slotOffset, dynamicsOffset: 0 }],
        provenance: { type: 'user', sourceId: id },
    });
}

function setClipFlags(options: {
    readonly locked?: boolean;
    readonly frozen?: boolean;
    readonly deleted?: boolean;
}): void {
    setTrackStoreState({
        ...defaultTrackState,
        tracks: trackStore.value!.tracks.map((track) => {
            let clips = track.clips.map((clip) =>
                clip.id === CLIP_ID ? { ...clip, locked: options.locked === true } : clip
            );
            if (options.deleted) {
                clips = track.clips.filter((clip) => clip.id !== CLIP_ID);
            }
            return { ...track, frozen: options.frozen === true, clips };
        }),
    });
}

describe('MIDI groove conflict guards — integration', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        clearHandlerRegistry();
        registerHandlerMap(getMidiGrooveHandlers());
        clearUndoHistory();
        grooveTemplateStore.set(structuredClone(defaultGrooveTemplateState));
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [createTrack({ id: TRACK_ID, name: 'MIDI', kind: 'midi' })],
        });
        addClip({ id: CLIP_ID, trackId: TRACK_ID, startBeat: 0, endBeat: 4, name: 'Clip', type: 'midi' });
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
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
    });

    it('returns conflict instead of throwing across groove lifecycle handlers and target-name collisions', () => {
        seedGroove('t1', 'Original', 0.1);
        seedGroove('t2', 'Taken', -0.1);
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

        expect(
            handleRenameGrooveTemplate.execute({
                type: 'renameGrooveTemplate',
                payload: { templateId: 't1', name: 'Taken', expectedName: 'Original' },
            })
        ).toEqual(expect.objectContaining({ status: 'conflict' }));
        expect(
            handleRestoreGrooveTemplateName.execute({
                type: 'restoreGrooveTemplateName',
                payload: { templateId: 't1', name: 'Taken', expectedName: 'Original' },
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
        seedGroove('t1', 'Recreated', -0.2);
        expect(
            handleRestoreDeletedGrooveTemplate.execute({ type: 'restoreDeletedGrooveTemplate', payload: snapshot })
        ).toEqual(expect.objectContaining({ status: 'conflict' }));
    });

    it('reports isNoop as false when guarded applyGroove, assignGrooveTemplate, or renameGrooveTemplate diverges even at target value', () => {
        seedGroove('g1', 'Current');
        assignGrooveTemplate({ consumerType: 'clip', consumerId: CLIP_ID, templateId: 'g1', amount: 0.5 });

        expect(
            handleApplyGroove.isNoop?.({
                type: 'applyGroove',
                payload: {
                    clipId: CLIP_ID,
                    grooveId: 'g1',
                    amount: 0.5,
                    expectedAssignment: { consumerType: 'clip', consumerId: CLIP_ID, templateId: 'g1', amount: 0.2 },
                },
            })
        ).toBe(false);
        expect(
            handleAssignGrooveTemplate.isNoop?.({
                type: 'assignGrooveTemplate',
                payload: {
                    consumerType: 'clip',
                    consumerId: CLIP_ID,
                    templateId: 'g1',
                    amount: 0.5,
                    expectedAssignment: { consumerType: 'clip', consumerId: CLIP_ID, templateId: 'g1', amount: 0.2 },
                },
            })
        ).toBe(false);
        expect(
            handleRenameGrooveTemplate.isNoop?.({
                type: 'renameGrooveTemplate',
                payload: { templateId: 'g1', name: 'Current', expectedName: 'Stale' },
            })
        ).toBe(false);

        setClipFlags({ locked: true });
        expect(
            handleApplyGroove.isNoop?.({
                type: 'applyGroove',
                payload: {
                    clipId: CLIP_ID,
                    grooveId: 'g1',
                    amount: 0.5,
                    expectedAssignment: { consumerType: 'clip', consumerId: CLIP_ID, templateId: 'g1', amount: 0.5 },
                },
            })
        ).toBe(false);
    });

    it('refuses applyGroove lone redo on deleted clip or collaborator divergence without orphan assignments', async () => {
        seedGroove('g-del', 'Del Groove');
        await executeAppAction({
            type: 'applyGroove',
            payload: { clipId: CLIP_ID, grooveId: 'g-del', amount: 0.6 },
        });
        await undo({ stepOverConflicts: false });
        expect(grooveTemplateStore.value?.assignments).toEqual([]);

        setClipFlags({ deleted: true });
        await redo({ stepOverConflicts: false });
        expect(grooveTemplateStore.value?.assignments).toEqual([]);
        expect(undoStore.value?.future).toHaveLength(1);

        // Restore clip, then diverge assignment before redo.
        addClip({ id: CLIP_ID, trackId: TRACK_ID, startBeat: 0, endBeat: 4, name: 'Clip', type: 'midi' });
        seedGroove('g-peer', 'Peer Groove');
        assignGrooveTemplate({ consumerType: 'clip', consumerId: CLIP_ID, templateId: 'g-peer', amount: 0.9 });
        await redo({ stepOverConflicts: false });
        expect(grooveTemplateStore.value?.assignments).toEqual([
            { consumerType: 'clip', consumerId: CLIP_ID, templateId: 'g-peer', amount: 0.9 },
        ]);
        expect(undoStore.value?.future).toHaveLength(1);
    });

    it('refuses restoreGrooveAssignment undo when clip is locked or track is frozen', async () => {
        seedGroove('g-prot', 'Prot Groove');
        await executeAppAction({
            type: 'applyGroove',
            payload: { clipId: CLIP_ID, grooveId: 'g-prot', amount: 0.5 },
        });

        setClipFlags({ locked: true });
        await undo({ stepOverConflicts: false });
        expect(grooveTemplateStore.value?.assignments).toEqual([
            { consumerType: 'clip', consumerId: CLIP_ID, templateId: 'g-prot', amount: 0.5 },
        ]);

        setClipFlags({ frozen: true });
        await undo({ stepOverConflicts: false });
        expect(grooveTemplateStore.value?.assignments).toEqual([
            { consumerType: 'clip', consumerId: CLIP_ID, templateId: 'g-prot', amount: 0.5 },
        ]);
    });

    it('refuses collaborator-diverged create, delete, and assign undo/redo end-to-end', async () => {
        // createGrooveTemplate undo refuses after collaborator rename.
        await executeAppAction({
            type: 'createGrooveTemplate',
            payload: {
                id: 'g-create',
                name: 'Created',
                subdivision: '1/16',
                slots: [{ index: 1, timingOffset: 0.1, dynamicsOffset: 0 }],
                provenance: { type: 'user', sourceId: 'g-create' },
            },
        });
        renameGrooveTemplate({ templateId: 'g-create', name: 'Peer Rename' });
        await undo({ stepOverConflicts: false });
        expect(grooveTemplateStore.value?.templates.find((template) => template.id === 'g-create')?.name).toBe(
            'Peer Rename'
        );

        // deleteGrooveTemplate redo refuses after collaborator changes assignments.
        clearUndoHistory();
        await executeAppAction({ type: 'deleteGrooveTemplate', payload: { templateId: 'g-create' } });
        await undo({ stepOverConflicts: false });
        assignGrooveTemplate({ consumerType: 'clip', consumerId: CLIP_ID, templateId: 'g-create', amount: 0.4 });
        await redo({ stepOverConflicts: false });
        expect(grooveTemplateStore.value?.templates.some((template) => template.id === 'g-create')).toBe(true);

        // assignGrooveTemplate redo refuses after collaborator changes assignment.
        clearUndoHistory();
        seedGroove('g-assign', 'Assign');
        await executeAppAction({
            type: 'assignGrooveTemplate',
            payload: { consumerType: 'clip', consumerId: CLIP_ID, templateId: 'g-assign', amount: 0.8 },
        });
        await undo({ stepOverConflicts: false });
        seedGroove('g-other', 'Other');
        assignGrooveTemplate({ consumerType: 'clip', consumerId: CLIP_ID, templateId: 'g-other', amount: 0.3 });
        await redo({ stepOverConflicts: false });
        expect(grooveTemplateStore.value?.assignments).toEqual([
            { consumerType: 'clip', consumerId: CLIP_ID, templateId: 'g-other', amount: 0.3 },
        ]);
    });

    it('guards plain delete redo with expectedTemplate and expectedAssignments (order-independent)', () => {
        seedGroove('del-t', 'Del');
        assignGrooveTemplate({ consumerType: 'clip', consumerId: 'a', templateId: 'del-t', amount: 0.5 });
        assignGrooveTemplate({ consumerType: 'clip', consumerId: 'b', templateId: 'del-t', amount: 0.7 });

        const described = handleDeleteGrooveTemplate.describe({
            type: 'deleteGrooveTemplate',
            payload: { templateId: 'del-t' },
        });
        if (described.redoAction?.type !== 'deleteGrooveTemplate') {
            throw new Error('Expected guarded deleteGrooveTemplate redoAction');
        }
        const originalAssignments = described.redoAction.payload.expectedAssignments ?? [];
        expect(
            handleDeleteGrooveTemplate.execute({
                type: 'deleteGrooveTemplate',
                payload: {
                    ...described.redoAction.payload,
                    expectedAssignments: [...originalAssignments].reverse(),
                },
            })
        ).toEqual(expect.objectContaining({ status: 'written' }));
    });

    it('round-trips batched create+rename, rename+delete, and extract+apply grooves and validates session entries', async () => {
        seedGroove('existing', 'Pocket');
        await executeAppActionBatch(
            [
                {
                    type: 'createGrooveTemplate',
                    payload: {
                        id: 't2',
                        name: 'Pocket',
                        subdivision: '1/16',
                        slots: [],
                        provenance: { type: 'user', sourceId: 't2' },
                    },
                },
                { type: 'renameGrooveTemplate', payload: { templateId: 't2', name: 'Tight' } },
            ],
            { groupId: 'create-and-rename', groupLabel: 'Create and rename' }
        );
        expect(grooveTemplateStore.value?.templates.find((template) => template.id === 't2')?.name).toBe('Tight');
        await undo();
        expect(grooveTemplateStore.value?.templates.some((template) => template.id === 't2')).toBe(false);
        await redo();
        expect(grooveTemplateStore.value?.templates.find((template) => template.id === 't2')?.name).toBe('Tight');

        await executeAppActionBatch(
            [
                { type: 'renameGrooveTemplate', payload: { templateId: 't2', name: 'B' } },
                { type: 'deleteGrooveTemplate', payload: { templateId: 't2' } },
            ],
            { groupId: 'rename-and-delete', groupLabel: 'Rename and delete' }
        );
        expect(grooveTemplateStore.value?.templates.some((template) => template.id === 't2')).toBe(false);
        await undo();
        expect(grooveTemplateStore.value?.templates.find((template) => template.id === 't2')?.name).toBe('Tight');
        await redo();
        expect(grooveTemplateStore.value?.templates.some((template) => template.id === 't2')).toBe(false);

        await executeAppActionBatch(
            [
                { type: 'extractGroove', payload: { clipId: CLIP_ID, templateId: 'batch-groove' } },
                { type: 'applyGroove', payload: { clipId: CLIP_ID, grooveId: 'batch-groove', amount: 0.75 } },
            ],
            { groupId: 'extract-and-apply', groupLabel: 'Extract and apply groove' }
        );
        await undo();
        expect(grooveTemplateStore.value?.assignments).toEqual([]);
        expect(grooveTemplateStore.value?.templates.some((template) => template.id === 'batch-groove')).toBe(false);
        await redo();
        expect(grooveTemplateStore.value?.templates.some((template) => template.id === 'batch-groove')).toBe(true);

        const applyAction = {
            type: 'applyGroove' as const,
            payload: { clipId: CLIP_ID, grooveId: 'batch-groove', amount: 0.5 },
        };
        const applyDescribed = handleApplyGroove.describe(applyAction);
        expect(
            isApplyGrooveSessionEntry({
                action: applyAction,
                inverseAction: applyDescribed.inverseAction ?? null,
                redoAction: applyDescribed.redoAction,
            })
        ).toBe(true);
        expect(
            isApplyGrooveSessionEntry({
                action: applyAction,
                inverseAction: applyDescribed.inverseAction ?? null,
                redoAction: undefined,
            })
        ).toBe(false);
        expect(
            isApplyGrooveSessionEntry({
                action: { type: 'applyGroove', payload: { ...applyAction.payload, expectedAssignment: null } },
                inverseAction: applyDescribed.inverseAction ?? null,
                redoAction: applyDescribed.redoAction,
            })
        ).toBe(false);

        const extractAction: Extract<Parameters<typeof handleExtractGroove.describe>[0], { type: 'extractGroove' }> = {
            type: 'extractGroove',
            payload: { clipId: CLIP_ID, templateId: 'tamper-groove' },
        };
        const extractDescribed = handleExtractGroove.describe(extractAction);
        if (extractDescribed.inverseAction?.type !== 'deleteGrooveTemplate') {
            throw new Error('Expected extract inverse');
        }
        expect(
            isExtractGrooveSessionEntry({
                action: extractAction,
                inverseAction: extractDescribed.inverseAction,
            })
        ).toBe(true);
        expect(
            isExtractGrooveSessionEntry({
                action: extractAction,
                inverseAction: {
                    type: 'deleteGrooveTemplate',
                    payload: { ...extractDescribed.inverseAction.payload, expectedAssignments: [] },
                },
            })
        ).toBe(false);
        expect(
            isExtractGrooveSessionEntry({
                action: extractAction,
                inverseAction: {
                    type: 'deleteGrooveTemplate',
                    payload: {
                        ...extractDescribed.inverseAction.payload,
                        expectedAssignments: [
                            { consumerType: 'clip', consumerId: CLIP_ID, templateId: 'tamper-groove', amount: 1 },
                        ],
                    },
                },
            })
        ).toBe(false);
    });

    it('adds no undo entry and writes nothing when applying Straight to an empty clip, unassigned clip with notes, or Straight clip', async () => {
        const emptyClipId = 'c-empty-groove';
        addClip({ id: emptyClipId, trackId: TRACK_ID, startBeat: 4, endBeat: 8, name: 'Empty', type: 'midi' });

        await executeAppAction({
            type: 'applyGroove',
            payload: { clipId: emptyClipId, grooveId: STRAIGHT_GROOVE_TEMPLATE_ID, amount: 0.5 },
        });
        expect(undoStore.value?.past).toEqual([]);
        expect(grooveTemplateStore.value?.assignments).toEqual([]);

        await executeAppAction({
            type: 'applyGroove',
            payload: { clipId: CLIP_ID, grooveId: STRAIGHT_GROOVE_TEMPLATE_ID, amount: 0.5 },
        });
        expect(undoStore.value?.past).toEqual([]);
        expect(grooveTemplateStore.value?.assignments).toEqual([]);

        const existingStraight = {
            consumerType: 'clip' as const,
            consumerId: CLIP_ID,
            templateId: STRAIGHT_GROOVE_TEMPLATE_ID,
            amount: 1,
        };
        grooveTemplateStore.set({
            ...grooveTemplateStore.value!,
            assignments: [existingStraight],
        });

        await executeAppAction({
            type: 'applyGroove',
            payload: { clipId: CLIP_ID, grooveId: STRAIGHT_GROOVE_TEMPLATE_ID, amount: 0.5 },
        });
        expect(undoStore.value?.past).toEqual([]);
        expect(grooveTemplateStore.value?.assignments).toEqual([existingStraight]);
    });

    it('applies, undoes, and redoes a project-template groove and switching it back to Straight', async () => {
        createGrooveTemplate({
            id: 'mpc60-project',
            name: 'MPC 60 Project',
            subdivision: '1/16',
            slots: [{ index: 1, timingOffset: 0.1, dynamicsOffset: 0 }],
            provenance: { type: 'builtin', sourceId: 'project-template:mpc60-65' },
        });

        await executeAppAction({
            type: 'applyGroove',
            payload: { clipId: CLIP_ID, grooveId: 'mpc60-project', amount: 0.75 },
        });
        expect(grooveTemplateStore.value?.assignments).toEqual([
            { consumerType: 'clip', consumerId: CLIP_ID, templateId: 'mpc60-project', amount: 0.75 },
        ]);

        await undo({ stepOverConflicts: false });
        expect(grooveTemplateStore.value?.assignments).toEqual([]);

        await redo({ stepOverConflicts: false });
        expect(grooveTemplateStore.value?.assignments).toEqual([
            { consumerType: 'clip', consumerId: CLIP_ID, templateId: 'mpc60-project', amount: 0.75 },
        ]);

        await executeAppAction({
            type: 'applyGroove',
            payload: { clipId: CLIP_ID, grooveId: STRAIGHT_GROOVE_TEMPLATE_ID, amount: 0.5 },
        });
        expect(grooveTemplateStore.value?.assignments).toEqual([
            { consumerType: 'clip', consumerId: CLIP_ID, templateId: STRAIGHT_GROOVE_TEMPLATE_ID, amount: 0.5 },
        ]);

        await undo({ stepOverConflicts: false });
        expect(grooveTemplateStore.value?.assignments).toEqual([
            { consumerType: 'clip', consumerId: CLIP_ID, templateId: 'mpc60-project', amount: 0.75 },
        ]);

        await redo({ stepOverConflicts: false });
        expect(grooveTemplateStore.value?.assignments).toEqual([
            { consumerType: 'clip', consumerId: CLIP_ID, templateId: STRAIGHT_GROOVE_TEMPLATE_ID, amount: 0.5 },
        ]);
    });

    it('batches Straight before a project-template groove without phantom undo state or false conflicts', async () => {
        createGrooveTemplate({
            id: 'mpc60-project',
            name: 'MPC 60 Project',
            subdivision: '1/16',
            slots: [{ index: 1, timingOffset: 0.1, dynamicsOffset: 0 }],
            provenance: { type: 'builtin', sourceId: 'project-template:mpc60-65' },
        });

        await executeAppActionBatch(
            [
                {
                    type: 'applyGroove',
                    payload: { clipId: CLIP_ID, grooveId: STRAIGHT_GROOVE_TEMPLATE_ID, amount: 0.5 },
                },
                {
                    type: 'applyGroove',
                    payload: { clipId: CLIP_ID, grooveId: 'mpc60-project', amount: 0.75 },
                },
            ],
            { groupId: 'straight-then-project', groupLabel: 'Straight then project groove' }
        );
        expect(grooveTemplateStore.value?.assignments).toEqual([
            { consumerType: 'clip', consumerId: CLIP_ID, templateId: 'mpc60-project', amount: 0.75 },
        ]);

        await undo({ stepOverConflicts: false });
        expect(grooveTemplateStore.value?.assignments).toEqual([]);

        const straightAtFull = {
            consumerType: 'clip' as const,
            consumerId: CLIP_ID,
            templateId: STRAIGHT_GROOVE_TEMPLATE_ID,
            amount: 1,
        };
        grooveTemplateStore.set({
            ...grooveTemplateStore.value!,
            assignments: [straightAtFull],
        });

        await executeAppActionBatch(
            [
                {
                    type: 'applyGroove',
                    payload: { clipId: CLIP_ID, grooveId: STRAIGHT_GROOVE_TEMPLATE_ID, amount: 0.5 },
                },
                {
                    type: 'applyGroove',
                    payload: { clipId: CLIP_ID, grooveId: 'mpc60-project', amount: 0.75 },
                },
            ],
            { groupId: 'straight-full-then-project', groupLabel: 'Straight full then project groove' }
        );
        expect(grooveTemplateStore.value?.assignments).toEqual([
            { consumerType: 'clip', consumerId: CLIP_ID, templateId: 'mpc60-project', amount: 0.75 },
        ]);

        await undo({ stepOverConflicts: false });
        expect(grooveTemplateStore.value?.assignments).toEqual([straightAtFull]);

        grooveTemplateStore.set({
            ...grooveTemplateStore.value!,
            assignments: [],
        });

        const guardedResult = await executeAppActionBatch(
            [
                {
                    type: 'applyGroove',
                    payload: { clipId: CLIP_ID, grooveId: STRAIGHT_GROOVE_TEMPLATE_ID, amount: 0.5 },
                },
                {
                    type: 'applyGroove',
                    payload: {
                        clipId: CLIP_ID,
                        grooveId: 'mpc60-project',
                        amount: 0.75,
                        expectedAssignment: null,
                    },
                },
            ],
            { groupId: 'straight-then-guarded-project', groupLabel: 'Straight then guarded project groove' }
        );
        expect(guardedResult.status).toBe('committed');
        expect(grooveTemplateStore.value?.assignments).toEqual([
            { consumerType: 'clip', consumerId: CLIP_ID, templateId: 'mpc60-project', amount: 0.75 },
        ]);
    });

    it('rejects a diverged expectedAssignment when targeting Straight on an unassigned clip', async () => {
        const divergedAction = {
            type: 'applyGroove' as const,
            payload: {
                clipId: CLIP_ID,
                grooveId: STRAIGHT_GROOVE_TEMPLATE_ID,
                amount: 0.5,
                expectedAssignment: {
                    consumerType: 'clip' as const,
                    consumerId: CLIP_ID,
                    templateId: STRAIGHT_GROOVE_TEMPLATE_ID,
                    amount: 1,
                },
            },
        };

        expect(handleApplyGroove.isNoop?.(divergedAction)).toBe(false);
        await expect(executeAppAction(divergedAction)).rejects.toThrow(/diverged from the expected value/);
        expect(grooveTemplateStore.value?.assignments).toEqual([]);
    });
});
