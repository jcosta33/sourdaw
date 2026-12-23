import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { addClip, createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppActionBatch, undo } from '#/modules/Command/useCases';

import { defaultGrooveTemplateState, grooveTemplateStore } from '../../../stores/grooveTemplateStore';
import { midiStore } from '../../../stores/midiStore';
import { getMidiGrooveHandlers } from '../../../useCases/getMidiGrooveHandlers';
import { assignGrooveTemplate } from '../../../useCases/grooveTemplates/assignGrooveTemplate';
import { createGrooveTemplate } from '../../../useCases/grooveTemplates/createGrooveTemplate';
import { deleteGrooveTemplate } from '../../../useCases/grooveTemplates/deleteGrooveTemplate';
import { handleApplyGroove } from '../handleApplyGroove';
import { handleAssignGrooveTemplate } from '../handleAssignGrooveTemplate';
import { handleDeleteGrooveTemplate } from '../handleDeleteGrooveTemplate';
import { handleRenameGrooveTemplate } from '../handleRenameGrooveTemplate';
import { handleRestoreGrooveAssignment } from '../handleRestoreGrooveAssignment';

const TRACK_ID = 't-groove-comp';
const AUDIO_TRACK_ID = 't-audio-comp';
const CLIP_ID = 'c-groove-comp';
const AUDIO_CLIP_ID = 'c-audio-comp';
const TEMPLATE_ID = 'g-comp-1';
const OTHER_TEMPLATE_ID = 'g-comp-2';
const MISSING_TEMPLATE_ID = 'g-missing';

function seedGroove(id: string, name: string, slotOffset = 0.1): void {
    createGrooveTemplate({
        id,
        name,
        subdivision: '1/16',
        slots: [{ index: 1, timingOffset: slotOffset, dynamicsOffset: 0 }],
        provenance: { type: 'user', sourceId: id },
    });
}

function setMidiClipFlags(options: { readonly locked?: boolean; readonly frozen?: boolean }): void {
    setTrackStoreState({
        ...defaultTrackState,
        tracks: trackStore.value!.tracks.map((track) => {
            if (track.id !== TRACK_ID) {
                return track;
            }
            return {
                ...track,
                frozen: options.frozen === true,
                clips: track.clips.map((clip) =>
                    clip.id === CLIP_ID ? { ...clip, locked: options.locked === true } : clip
                ),
            };
        }),
    });
}

describe('groove batch compensation — integration', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        clearHandlerRegistry();
        registerHandlerMap(getMidiGrooveHandlers());
        clearUndoHistory();
        grooveTemplateStore.set(structuredClone(defaultGrooveTemplateState));
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [
                createTrack({ id: TRACK_ID, name: 'MIDI', kind: 'midi' }),
                createTrack({ id: AUDIO_TRACK_ID, name: 'Audio', kind: 'audio' }),
            ],
        });
        addClip({ id: CLIP_ID, trackId: TRACK_ID, startBeat: 0, endBeat: 4, name: 'Clip', type: 'midi' });
        addClip({
            id: AUDIO_CLIP_ID,
            trackId: AUDIO_TRACK_ID,
            startBeat: 0,
            endBeat: 4,
            name: 'Audio Clip',
            type: 'audio',
        });
        midiStore.set({
            notesByClipId: {
                [CLIP_ID]: [
                    { id: 'n1', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100, probability: 1 },
                    { id: 'n2', pitch: 60, startBeat: 0.5, duration: 0.25, velocity: 90, probability: 1 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        seedGroove(TEMPLATE_ID, 'Pocket');
        seedGroove(OTHER_TEMPLATE_ID, 'Swing');
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
    });

    describe('applyGroove with requireCompensation: true', () => {
        it('returns conflicted instead of rejected when template is missing from the groove pool', async () => {
            const result = await executeAppActionBatch(
                [{ type: 'applyGroove', payload: { clipId: CLIP_ID, grooveId: MISSING_TEMPLATE_ID, amount: 0.75 } }],
                { requireCompensation: true }
            );

            expect(result).toEqual({
                status: 'conflicted',
                actions: [],
                reason: expect.stringContaining(`Groove template "${MISSING_TEMPLATE_ID}" is not in the groove pool`),
            });
            expect(grooveTemplateStore.value?.assignments).toEqual([]);
        });

        it('returns conflicted instead of rejected when clip is locked', async () => {
            setMidiClipFlags({ locked: true });

            const result = await executeAppActionBatch(
                [{ type: 'applyGroove', payload: { clipId: CLIP_ID, grooveId: TEMPLATE_ID, amount: 0.5 } }],
                { requireCompensation: true }
            );

            expect(result).toEqual({
                status: 'conflicted',
                actions: [],
                reason: expect.stringContaining(`Clip "${CLIP_ID}" is locked`),
            });
            expect(grooveTemplateStore.value?.assignments).toEqual([]);
        });

        it('returns conflicted instead of rejected when track is frozen', async () => {
            setMidiClipFlags({ frozen: true });

            const result = await executeAppActionBatch(
                [{ type: 'applyGroove', payload: { clipId: CLIP_ID, grooveId: TEMPLATE_ID, amount: 0.5 } }],
                { requireCompensation: true }
            );

            expect(result).toEqual({
                status: 'conflicted',
                actions: [],
                reason: expect.stringContaining(`Clip "${CLIP_ID}" is on a frozen track`),
            });
            expect(grooveTemplateStore.value?.assignments).toEqual([]);
        });

        it('returns conflicted instead of rejected when target is an audio clip', async () => {
            const result = await executeAppActionBatch(
                [{ type: 'applyGroove', payload: { clipId: AUDIO_CLIP_ID, grooveId: TEMPLATE_ID, amount: 0.5 } }],
                { requireCompensation: true }
            );

            expect(result).toEqual({
                status: 'conflicted',
                actions: [],
                reason: expect.stringContaining(`Clip "${AUDIO_CLIP_ID}" is not a MIDI clip`),
            });
            expect(grooveTemplateStore.value?.assignments).toEqual([]);
        });

        it('returns conflicted instead of rejected when expectedAssignment diverges', async () => {
            assignGrooveTemplate({
                consumerType: 'clip',
                consumerId: CLIP_ID,
                templateId: OTHER_TEMPLATE_ID,
                amount: 0.9,
            });

            const result = await executeAppActionBatch(
                [
                    {
                        type: 'applyGroove',
                        payload: {
                            clipId: CLIP_ID,
                            grooveId: TEMPLATE_ID,
                            amount: 0.5,
                            expectedAssignment: null,
                        },
                    },
                ],
                { requireCompensation: true }
            );

            expect(result).toEqual({
                status: 'conflicted',
                actions: [],
                reason: expect.stringContaining(`diverged from the expected value`),
            });
            expect(grooveTemplateStore.value?.assignments).toEqual([
                { consumerType: 'clip', consumerId: CLIP_ID, templateId: OTHER_TEMPLATE_ID, amount: 0.9 },
            ]);
        });
    });

    describe('sibling groove handlers with requireCompensation: true', () => {
        it('returns conflicted for assignGrooveTemplate on locked clip, missing template, and diverged expectedAssignment', async () => {
            setMidiClipFlags({ locked: true });
            const lockedResult = await executeAppActionBatch(
                [
                    {
                        type: 'assignGrooveTemplate',
                        payload: {
                            consumerType: 'clip',
                            consumerId: CLIP_ID,
                            templateId: TEMPLATE_ID,
                            amount: 0.6,
                            expectedAssignment: null,
                        },
                    },
                ],
                { requireCompensation: true }
            );
            expect(lockedResult).toEqual({
                status: 'conflicted',
                actions: [],
                reason: expect.stringContaining(`Clip "${CLIP_ID}" is locked`),
            });

            setMidiClipFlags({ locked: false });
            const missingResult = await executeAppActionBatch(
                [
                    {
                        type: 'assignGrooveTemplate',
                        payload: {
                            consumerType: 'clip',
                            consumerId: CLIP_ID,
                            templateId: MISSING_TEMPLATE_ID,
                            amount: 0.6,
                            expectedAssignment: null,
                        },
                    },
                ],
                { requireCompensation: true }
            );
            expect(missingResult).toEqual({
                status: 'conflicted',
                actions: [],
                reason: expect.stringContaining(`Groove template "${MISSING_TEMPLATE_ID}" is not in the groove pool`),
            });

            assignGrooveTemplate({
                consumerType: 'clip',
                consumerId: CLIP_ID,
                templateId: OTHER_TEMPLATE_ID,
                amount: 0.4,
            });
            const divergedResult = await executeAppActionBatch(
                [
                    {
                        type: 'assignGrooveTemplate',
                        payload: {
                            consumerType: 'clip',
                            consumerId: CLIP_ID,
                            templateId: TEMPLATE_ID,
                            amount: 0.6,
                            expectedAssignment: null,
                        },
                    },
                ],
                { requireCompensation: true }
            );
            expect(divergedResult).toEqual({
                status: 'conflicted',
                actions: [],
                reason: expect.stringContaining(`diverged from the expected value`),
            });
            expect(grooveTemplateStore.value?.assignments).toEqual([
                { consumerType: 'clip', consumerId: CLIP_ID, templateId: OTHER_TEMPLATE_ID, amount: 0.4 },
            ]);
        });

        it('returns conflicted for renameGrooveTemplate on diverged expectedName and taken target name', async () => {
            const divergedResult = await executeAppActionBatch(
                [
                    {
                        type: 'renameGrooveTemplate',
                        payload: { templateId: TEMPLATE_ID, name: 'New Pocket', expectedName: 'Stale Name' },
                    },
                ],
                { requireCompensation: true }
            );
            expect(divergedResult).toEqual({
                status: 'conflicted',
                actions: [],
                reason: expect.stringContaining('diverged from expected name'),
            });

            const takenResult = await executeAppActionBatch(
                [
                    {
                        type: 'renameGrooveTemplate',
                        payload: { templateId: TEMPLATE_ID, name: 'Swing', expectedName: 'Pocket' },
                    },
                ],
                { requireCompensation: true }
            );
            expect(takenResult).toEqual({
                status: 'conflicted',
                actions: [],
                reason: expect.stringContaining('target name "Swing" is unavailable'),
            });
            expect(grooveTemplateStore.value?.templates.find((template) => template.id === TEMPLATE_ID)?.name).toBe(
                'Pocket'
            );
        });
    });

    describe('guard preservation and valid round-trips', () => {
        it('returns false from canReapplyAfterDivergence for unguarded groove actions', () => {
            expect(
                handleRestoreGrooveAssignment.canReapplyAfterDivergence?.({
                    type: 'restoreGrooveAssignment',
                    payload: { consumerType: 'clip', consumerId: CLIP_ID, assignment: null },
                })
            ).toBe(false);

            expect(
                handleApplyGroove.canReapplyAfterDivergence?.({
                    type: 'applyGroove',
                    payload: { clipId: CLIP_ID, grooveId: TEMPLATE_ID, amount: 0.5 },
                })
            ).toBe(false);

            expect(
                handleAssignGrooveTemplate.canReapplyAfterDivergence?.({
                    type: 'assignGrooveTemplate',
                    payload: { consumerType: 'clip', consumerId: CLIP_ID, templateId: TEMPLATE_ID, amount: 0.5 },
                })
            ).toBe(false);

            expect(
                handleRenameGrooveTemplate.canReapplyAfterDivergence?.({
                    type: 'renameGrooveTemplate',
                    payload: { templateId: TEMPLATE_ID, name: 'Renamed' },
                })
            ).toBe(false);

            expect(
                handleDeleteGrooveTemplate.canReapplyAfterDivergence?.({
                    type: 'deleteGrooveTemplate',
                    payload: { templateId: TEMPLATE_ID },
                })
            ).toBe(false);
        });

        it('keeps validate and execute refusing guarded restoreGrooveAssignment on protected, diverged, or missing targets', () => {
            const expectedAssignment = {
                consumerType: 'clip' as const,
                consumerId: CLIP_ID,
                templateId: TEMPLATE_ID,
                amount: 0.5,
            };
            assignGrooveTemplate(expectedAssignment);

            const restoreAction = {
                type: 'restoreGrooveAssignment' as const,
                payload: {
                    consumerType: 'clip' as const,
                    consumerId: CLIP_ID,
                    assignment: null,
                    expectedAssignment,
                },
            };

            setMidiClipFlags({ locked: true });
            expect(
                handleRestoreGrooveAssignment.validate?.(restoreAction, { actions: [restoreAction], actionIndex: 0 })
            ).toBe(false);
            expect(handleRestoreGrooveAssignment.execute(restoreAction)).toEqual(
                expect.objectContaining({ status: 'conflict' })
            );

            setMidiClipFlags({ frozen: true });
            expect(
                handleRestoreGrooveAssignment.validate?.(restoreAction, { actions: [restoreAction], actionIndex: 0 })
            ).toBe(false);
            expect(handleRestoreGrooveAssignment.execute(restoreAction)).toEqual(
                expect.objectContaining({ status: 'conflict' })
            );

            const audioRestore = {
                type: 'restoreGrooveAssignment' as const,
                payload: {
                    consumerType: 'clip' as const,
                    consumerId: AUDIO_CLIP_ID,
                    assignment: null,
                    expectedAssignment: {
                        consumerType: 'clip' as const,
                        consumerId: AUDIO_CLIP_ID,
                        templateId: TEMPLATE_ID,
                        amount: 0.5,
                    },
                },
            };
            expect(
                handleRestoreGrooveAssignment.validate?.(audioRestore, { actions: [audioRestore], actionIndex: 0 })
            ).toBe(false);
            expect(handleRestoreGrooveAssignment.execute(audioRestore)).toEqual(
                expect.objectContaining({ status: 'conflict' })
            );

            setMidiClipFlags({ locked: false, frozen: false });
            assignGrooveTemplate({
                consumerType: 'clip',
                consumerId: CLIP_ID,
                templateId: OTHER_TEMPLATE_ID,
                amount: 0.9,
            });
            expect(
                handleRestoreGrooveAssignment.validate?.(restoreAction, { actions: [restoreAction], actionIndex: 0 })
            ).toBe(false);
            expect(handleRestoreGrooveAssignment.execute(restoreAction)).toEqual(
                expect.objectContaining({ status: 'conflict' })
            );

            deleteGrooveTemplate(TEMPLATE_ID);
            const restoreMissingTemplate = {
                type: 'restoreGrooveAssignment' as const,
                payload: {
                    consumerType: 'clip' as const,
                    consumerId: CLIP_ID,
                    assignment: {
                        consumerType: 'clip' as const,
                        consumerId: CLIP_ID,
                        templateId: TEMPLATE_ID,
                        amount: 0.5,
                    },
                    expectedAssignment: {
                        consumerType: 'clip' as const,
                        consumerId: CLIP_ID,
                        templateId: OTHER_TEMPLATE_ID,
                        amount: 0.9,
                    },
                },
            };
            expect(
                handleRestoreGrooveAssignment.validate?.(restoreMissingTemplate, {
                    actions: [restoreMissingTemplate],
                    actionIndex: 0,
                })
            ).toBe(false);
            expect(handleRestoreGrooveAssignment.execute(restoreMissingTemplate)).toEqual(
                expect.objectContaining({ status: 'conflict' })
            );
        });

        it('commits and undoes valid applyGroove and renameGrooveTemplate batches with requireCompensation: true', async () => {
            const applyResult = await executeAppActionBatch(
                [{ type: 'applyGroove', payload: { clipId: CLIP_ID, grooveId: TEMPLATE_ID, amount: 0.75 } }],
                { requireCompensation: true, groupId: 'apply-valid', groupLabel: 'Apply groove' }
            );
            expect(applyResult.status).toBe('committed');
            expect(grooveTemplateStore.value?.assignments).toEqual([
                { consumerType: 'clip', consumerId: CLIP_ID, templateId: TEMPLATE_ID, amount: 0.75 },
            ]);
            expect(undoStore.value?.past).toHaveLength(1);

            await undo({ stepOverConflicts: false });
            expect(grooveTemplateStore.value?.assignments).toEqual([]);

            const renameResult = await executeAppActionBatch(
                [
                    {
                        type: 'renameGrooveTemplate',
                        payload: { templateId: TEMPLATE_ID, name: 'Tight Pocket', expectedName: 'Pocket' },
                    },
                ],
                { requireCompensation: true, groupId: 'rename-valid', groupLabel: 'Rename groove' }
            );
            expect(renameResult.status).toBe('committed');
            expect(grooveTemplateStore.value?.templates.find((template) => template.id === TEMPLATE_ID)?.name).toBe(
                'Tight Pocket'
            );

            await undo({ stepOverConflicts: false });
            expect(grooveTemplateStore.value?.templates.find((template) => template.id === TEMPLATE_ID)?.name).toBe(
                'Pocket'
            );
        });
    });
});
