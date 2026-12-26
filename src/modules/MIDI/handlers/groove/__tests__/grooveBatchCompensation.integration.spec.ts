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
import { handleRestoreDeletedGrooveTemplate } from '../handleRestoreDeletedGrooveTemplate';
import { handleRestoreGrooveAssignment } from '../handleRestoreGrooveAssignment';
import { handleRestoreGrooveTemplateName } from '../handleRestoreGrooveTemplateName';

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
        it.each([
            {
                name: 'template is missing from the groove pool',
                setup: () => {},
                clipId: CLIP_ID,
                grooveId: MISSING_TEMPLATE_ID,
                reason: `Groove template "${MISSING_TEMPLATE_ID}" is not in the groove pool`,
            },
            {
                name: 'clip is locked',
                setup: () => setMidiClipFlags({ locked: true }),
                clipId: CLIP_ID,
                grooveId: TEMPLATE_ID,
                reason: `Clip "${CLIP_ID}" is locked`,
            },
            {
                name: 'track is frozen',
                setup: () => setMidiClipFlags({ frozen: true }),
                clipId: CLIP_ID,
                grooveId: TEMPLATE_ID,
                reason: `Clip "${CLIP_ID}" is on a frozen track`,
            },
            {
                name: 'target is an audio clip',
                setup: () => {},
                clipId: AUDIO_CLIP_ID,
                grooveId: TEMPLATE_ID,
                reason: `Clip "${AUDIO_CLIP_ID}" is not a MIDI clip`,
            },
        ])('returns conflicted instead of rejected when $name', async ({ setup, clipId, grooveId, reason }) => {
            setup();
            const result = await executeAppActionBatch(
                [{ type: 'applyGroove', payload: { clipId, grooveId, amount: 0.5 } }],
                { requireCompensation: true }
            );
            expect(result).toEqual({
                status: 'conflicted',
                actions: [],
                reason: expect.stringContaining(reason),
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

        it('returns conflicted for deleteGrooveTemplate when expectedTemplate diverges', async () => {
            const template = grooveTemplateStore.value?.templates.find((candidate) => candidate.id === TEMPLATE_ID);
            if (!template) {
                throw new Error('Expected seeded template');
            }
            const result = await executeAppActionBatch(
                [
                    {
                        type: 'deleteGrooveTemplate',
                        payload: { templateId: TEMPLATE_ID, expectedTemplate: { ...template, name: 'Stale Name' } },
                    },
                ],
                { requireCompensation: true }
            );
            expect(result).toEqual({
                status: 'conflicted',
                actions: [],
                reason: expect.stringContaining(`Groove template "${TEMPLATE_ID}" changed after it was extracted`),
            });
            expect(grooveTemplateStore.value?.templates.some((candidate) => candidate.id === TEMPLATE_ID)).toBe(true);
        });
    });

    describe('guard preservation and valid round-trips', () => {
        it('returns true from canReapplyAfterDivergence for valid guards even when live state is conflicted', () => {
            const template = grooveTemplateStore.value!.templates.find((c) => c.id === TEMPLATE_ID)!;
            const assignment = {
                consumerType: 'clip' as const,
                consumerId: CLIP_ID,
                templateId: TEMPLATE_ID,
                amount: 0.5,
            };
            setMidiClipFlags({ locked: true });
            const cases = [
                handleRestoreGrooveAssignment.canReapplyAfterDivergence?.({
                    type: 'restoreGrooveAssignment',
                    payload: { consumerType: 'clip', consumerId: CLIP_ID, assignment: null, expectedAssignment: null },
                }),
                handleApplyGroove.canReapplyAfterDivergence?.({
                    type: 'applyGroove',
                    payload: { clipId: CLIP_ID, grooveId: MISSING_TEMPLATE_ID, amount: 0.5, expectedAssignment: null },
                }),
                handleAssignGrooveTemplate.canReapplyAfterDivergence?.({
                    type: 'assignGrooveTemplate',
                    payload: { ...assignment, expectedAssignment: assignment },
                }),
                handleRenameGrooveTemplate.canReapplyAfterDivergence?.({
                    type: 'renameGrooveTemplate',
                    payload: { templateId: TEMPLATE_ID, name: 'Swing', expectedName: 'Stale' },
                }),
                handleRestoreGrooveTemplateName.canReapplyAfterDivergence?.({
                    type: 'restoreGrooveTemplateName',
                    payload: { templateId: TEMPLATE_ID, name: 'Swing', expectedName: 'Stale' },
                }),
                handleDeleteGrooveTemplate.canReapplyAfterDivergence?.({
                    type: 'deleteGrooveTemplate',
                    payload: { templateId: TEMPLATE_ID, expectedTemplate: template, expectedAssignments: [assignment] },
                }),
                handleRestoreDeletedGrooveTemplate.canReapplyAfterDivergence?.({
                    type: 'restoreDeletedGrooveTemplate',
                    payload: { template, templateIndex: 0, assignments: [{ index: 0, assignment }] },
                }),
            ];
            expect(cases).toEqual(cases.map(() => true));
        });

        it('returns false from canReapplyAfterDivergence for blank names and malformed guards or snapshots', () => {
            const template = grooveTemplateStore.value!.templates.find((c) => c.id === TEMPLATE_ID)!;
            const bad = { consumerType: 'clip' as const, consumerId: CLIP_ID, templateId: TEMPLATE_ID, amount: 2 };
            const cases = [
                handleRenameGrooveTemplate.canReapplyAfterDivergence?.({
                    type: 'renameGrooveTemplate',
                    payload: { templateId: TEMPLATE_ID, name: 'A', expectedName: '' },
                }),
                handleRenameGrooveTemplate.canReapplyAfterDivergence?.({
                    type: 'renameGrooveTemplate',
                    payload: { templateId: TEMPLATE_ID, name: 'A', expectedName: '   ' },
                }),
                handleRestoreGrooveTemplateName.canReapplyAfterDivergence?.({
                    type: 'restoreGrooveTemplateName',
                    payload: { templateId: TEMPLATE_ID, name: 'A', expectedName: '' },
                }),
                handleRestoreGrooveTemplateName.canReapplyAfterDivergence?.({
                    type: 'restoreGrooveTemplateName',
                    payload: { templateId: TEMPLATE_ID, name: 'A', expectedName: '   ' },
                }),
                handleRestoreGrooveAssignment.canReapplyAfterDivergence?.({
                    type: 'restoreGrooveAssignment',
                    payload: { consumerType: 'clip', consumerId: CLIP_ID, assignment: null, expectedAssignment: bad },
                }),
                handleApplyGroove.canReapplyAfterDivergence?.({
                    type: 'applyGroove',
                    payload: { clipId: CLIP_ID, grooveId: TEMPLATE_ID, expectedAssignment: bad },
                }),
                handleAssignGrooveTemplate.canReapplyAfterDivergence?.({
                    type: 'assignGrooveTemplate',
                    payload: {
                        consumerType: 'clip',
                        consumerId: CLIP_ID,
                        templateId: TEMPLATE_ID,
                        amount: 0.5,
                        expectedAssignment: bad,
                    },
                }),
                handleDeleteGrooveTemplate.canReapplyAfterDivergence?.({
                    type: 'deleteGrooveTemplate',
                    payload: { templateId: OTHER_TEMPLATE_ID, expectedTemplate: template },
                }),
                handleDeleteGrooveTemplate.canReapplyAfterDivergence?.({
                    type: 'deleteGrooveTemplate',
                    payload: { templateId: TEMPLATE_ID, expectedTemplate: template, expectedAssignments: [bad] },
                }),
                handleRestoreDeletedGrooveTemplate.canReapplyAfterDivergence?.({
                    type: 'restoreDeletedGrooveTemplate',
                    payload: { template, templateIndex: 1.5, assignments: [] },
                }),
                handleRestoreDeletedGrooveTemplate.canReapplyAfterDivergence?.({
                    type: 'restoreDeletedGrooveTemplate',
                    payload: {
                        template,
                        templateIndex: 0,
                        assignments: [
                            {
                                index: 0,
                                assignment: {
                                    consumerType: 'clip',
                                    consumerId: CLIP_ID,
                                    templateId: OTHER_TEMPLATE_ID,
                                    amount: 0.5,
                                },
                            },
                        ],
                    },
                }),
            ];
            expect(cases).toEqual(cases.map(() => false));
        });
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

            const assertRestoreRefused = (action: Parameters<typeof handleRestoreGrooveAssignment.execute>[0]) => {
                expect(handleRestoreGrooveAssignment.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(
                    false
                );
                expect(handleRestoreGrooveAssignment.execute(action)).toEqual(
                    expect.objectContaining({ status: 'conflict' })
                );
            };

            setMidiClipFlags({ locked: true });
            assertRestoreRefused(restoreAction);

            setMidiClipFlags({ frozen: true });
            assertRestoreRefused(restoreAction);

            assertRestoreRefused({
                type: 'restoreGrooveAssignment',
                payload: {
                    consumerType: 'clip',
                    consumerId: AUDIO_CLIP_ID,
                    assignment: null,
                    expectedAssignment: {
                        consumerType: 'clip',
                        consumerId: AUDIO_CLIP_ID,
                        templateId: TEMPLATE_ID,
                        amount: 0.5,
                    },
                },
            });

            setMidiClipFlags({ locked: false, frozen: false });
            assignGrooveTemplate({
                consumerType: 'clip',
                consumerId: CLIP_ID,
                templateId: OTHER_TEMPLATE_ID,
                amount: 0.9,
            });
            assertRestoreRefused(restoreAction);

            deleteGrooveTemplate(TEMPLATE_ID);
            assertRestoreRefused({
                type: 'restoreGrooveAssignment',
                payload: {
                    consumerType: 'clip',
                    consumerId: CLIP_ID,
                    assignment: expectedAssignment,
                    expectedAssignment: {
                        consumerType: 'clip',
                        consumerId: CLIP_ID,
                        templateId: OTHER_TEMPLATE_ID,
                        amount: 0.9,
                    },
                },
            });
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
