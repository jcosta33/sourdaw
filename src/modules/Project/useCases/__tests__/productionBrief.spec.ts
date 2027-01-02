import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { defaultTrackState, timelineEditingStore } from '#/modules/Arrangement/stores';
import {
    addClip,
    addMarker,
    addSection,
    createTrack,
    restoreAdjustmentLayerSnapshot,
    setTrackStoreState,
} from '#/modules/Arrangement/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { addAutomationLane, addAutomationPoint } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { addChordEvent, clearChordTrack } from '#/modules/MIDI/useCases';
import { toggleRippleEditing } from '#/modules/WorkspaceShell/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { handleSetProductionBrief } from '../../handlers/project/handleSetProductionBrief';
import { createDefaultProductionBrief, isProductionBrief, type ProductionBrief } from '../../models/ProductionBrief';
import { defaultProjectStoreState, projectStore } from '../../stores/projectStore';
import { acceptCreativeIntent } from '../acceptCreativeIntent';
import { doesProductionBriefAllowActionBatch } from '../doesProductionBriefAllowActionBatch';
import { getProjectHandlers } from '../getProjectHandlers';
import { markDirty } from '../projectPersistence/saveProject/markDirty';

describe('production brief', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            productionBrief: createDefaultProductionBrief(100),
        });
        setTrackStoreState({
            ...structuredClone(defaultTrackState),
            tracks: [
                createTrack({ id: 'track-drums', name: 'Drums', kind: 'audio' }),
                createTrack({ id: 'track-guitar', name: 'Guitar', kind: 'audio' }),
            ],
        });
        addClip({
            id: 'clip-1',
            trackId: 'track-drums',
            name: 'Verse drums',
            type: 'audio',
            startBeat: 0,
            endBeat: 8,
        });
        addAutomationLane('track-drums', 'gain', 'Gain', 'lane-drums-gain');
        addAutomationPoint('lane-drums-gain', {
            id: 'point-drums-chorus',
            beat: 40,
            value: 0.7,
            curve: 'linear',
            tension: 0,
        });
        clearUndoHistory();
        addClip({
            id: 'clip-2',
            trackId: 'track-guitar',
            name: 'Outro guitar',
            type: 'audio',
            startBeat: 50,
            endBeat: 60,
        });
        addClip({
            id: 'clip-prechorus',
            trackId: 'track-guitar',
            name: 'Pre-chorus guitar',
            type: 'audio',
            startBeat: 24,
            endBeat: 32,
        });
        addClip({
            id: 'clip-chorus',
            trackId: 'track-guitar',
            name: 'Chorus guitar',
            type: 'audio',
            startBeat: 36,
            endBeat: 40,
        });
        addSection(32, 48, 'Chorus One', 'section-chorus');
        addSection(64, 80, 'Outro', 'section-outro');
        addMarker(40, 'Chorus hit', 'marker-chorus');
        clearChordTrack();
        addChordEvent(38, 0, 'major', 4, 'chord-chorus');
        restoreAdjustmentLayerSnapshot({
            layers: [
                {
                    id: 'layer-chorus',
                    name: 'Chorus lift',
                    effectType: 'volume',
                    parameters: [],
                    affectedTrackIds: ['track-guitar'],
                    insertionIndex: 0,
                    regions: [
                        {
                            id: 'region-chorus',
                            startBeat: 36,
                            endBeat: 44,
                            blend: 1,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                    ],
                    enabled: true,
                    mix: 1,
                    color: '#ffffff',
                },
                {
                    id: 'layer-global',
                    name: 'Global color',
                    effectType: 'saturation',
                    parameters: [],
                    affectedTrackIds: [],
                    insertionIndex: 1,
                    regions: [],
                    enabled: true,
                    mix: 1,
                    color: '#eeeeee',
                },
            ],
        });
        if (timelineEditingStore.value?.rippleEditing) {
            toggleRippleEditing();
        }
        addClip({
            id: 'clip-3',
            trackId: 'track-guitar',
            name: 'Outro guitar fill',
            type: 'audio',
            startBeat: 70,
            endBeat: 72,
        });
    });

    afterEach(() => {
        if (timelineEditingStore.value?.rippleEditing) {
            toggleRippleEditing();
        }
        clearUndoHistory();
        clearHandlerRegistry();
        modulationStore.set({ modulators: [] });
        automationStore.set({ lanes: [] });
    });

    it('starts every project with collaborative versioned intent truth', () => {
        expect(projectStore.value).toHaveProperty('productionBrief.schemaVersion', 1);
    });

    it('rejects malformed timestamps and duplicate durable intent identities', () => {
        const current = createDefaultProductionBrief(100);
        expect(isProductionBrief({ ...current, updatedAt: 99 })).toBe(false);
        expect(
            isProductionBrief({
                ...current,
                hardConstraints: [
                    {
                        id: 'intent-1',
                        scope: { kind: 'project' },
                        statement: 'Keep the arrangement sparse',
                        createdAt: 100,
                    },
                ],
                preferences: [
                    {
                        id: 'intent-1',
                        scope: { kind: 'project' },
                        statement: 'Prefer natural dynamics',
                        createdAt: 100,
                    },
                ],
            })
        ).toBe(false);
    });

    it('commits a guarded creative decision and rejects a later rewrite of locked intent', () => {
        const current = projectStore.value!.productionBrief;
        const lockedDecision: ProductionBrief['decisions'][number] = {
            id: 'decision-vocal-space',
            scope: { kind: 'track', trackId: 'track-vocal' },
            statement: 'Keep the lead vocal dry in verses',
            rationale: 'Preserve intimacy',
            status: 'locked',
            sourceRunId: 'run-1',
            relatedBatchId: 'batch-1',
            supersededByDecisionId: null,
            createdAt: 110,
        };
        const accepted: ProductionBrief = {
            ...current,
            revision: 1,
            decisions: [lockedDecision],
            updatedAt: 110,
        };

        expect(
            handleSetProductionBrief.execute({
                type: 'setProductionBrief',
                payload: { expectedRevision: 0, brief: accepted },
            })
        ).toEqual({
            status: 'written',
            afterCommit: markDirty,
            afterAmbiguousCommit: markDirty,
        });
        expect(projectStore.value?.productionBrief.decisions).toEqual([lockedDecision]);

        const rewritten: ProductionBrief = {
            ...accepted,
            revision: 2,
            decisions: [{ ...lockedDecision, statement: 'Make the lead vocal wide' }],
            updatedAt: 120,
        };
        expect(
            handleSetProductionBrief.execute({
                type: 'setProductionBrief',
                payload: { expectedRevision: 1, brief: rewritten },
            })
        ).toEqual({ status: 'conflict' });
        expect(projectStore.value?.productionBrief).toEqual(accepted);

        const forged = {
            type: 'setProductionBrief' as const,
            payload: { expectedRevision: 1, brief: rewritten },
        };
        Object.assign(forged.payload, { allowLockedIntentChanges: true });
        expect(handleSetProductionBrief.execute(forged)).toEqual({ status: 'conflict' });
        expect(projectStore.value?.productionBrief).toEqual(accepted);
    });

    it('retains accepted decision identity and requires explicit supersession', () => {
        const current = projectStore.value!.productionBrief;
        const acceptedDecision: ProductionBrief['decisions'][number] = {
            id: 'decision-vocal-space',
            scope: { kind: 'track', trackId: 'track-vocal' },
            statement: 'Keep the lead vocal dry in verses',
            rationale: 'Preserve intimacy',
            status: 'accepted',
            sourceRunId: 'run-1',
            relatedBatchId: 'batch-1',
            supersededByDecisionId: null,
            createdAt: 110,
        };
        const accepted: ProductionBrief = {
            ...current,
            revision: 1,
            decisions: [acceptedDecision],
            updatedAt: 110,
        };
        expect(
            handleSetProductionBrief.execute({
                type: 'setProductionBrief',
                payload: { expectedRevision: 0, brief: accepted },
            })
        ).toEqual({
            status: 'written',
            afterCommit: markDirty,
            afterAmbiguousCommit: markDirty,
        });

        const rewritten: ProductionBrief = {
            ...accepted,
            revision: 2,
            decisions: [{ ...acceptedDecision, statement: 'Make the lead vocal wide' }],
            updatedAt: 120,
        };
        expect(
            handleSetProductionBrief.execute({
                type: 'setProductionBrief',
                payload: { expectedRevision: 1, brief: rewritten },
            })
        ).toEqual({ status: 'conflict' });
        expect(projectStore.value?.productionBrief).toEqual(accepted);

        const replacement: ProductionBrief['decisions'][number] = {
            id: 'decision-vocal-space-wide',
            scope: { kind: 'track', trackId: 'track-vocal' },
            statement: 'Make the lead vocal wide',
            rationale: 'Open the chorus',
            status: 'accepted',
            sourceRunId: 'run-2',
            relatedBatchId: 'batch-2',
            supersededByDecisionId: null,
            createdAt: 121,
        };
        const superseded: ProductionBrief = {
            ...accepted,
            revision: 2,
            decisions: [
                {
                    ...acceptedDecision,
                    status: 'superseded',
                    supersededByDecisionId: replacement.id,
                },
                replacement,
            ],
            updatedAt: 121,
        };
        expect(
            handleSetProductionBrief.execute({
                type: 'setProductionBrief',
                payload: { expectedRevision: 1, brief: superseded },
            })
        ).toEqual({
            status: 'written',
            afterCommit: markDirty,
            afterAmbiguousCommit: markDirty,
        });
        expect(projectStore.value?.productionBrief.decisions).toEqual(superseded.decisions);
    });

    it('does not supersede a decision protected by an explicit decision lock', () => {
        const current = projectStore.value!.productionBrief;
        const acceptedDecision: ProductionBrief['decisions'][number] = {
            id: 'decision-vocal-space',
            scope: { kind: 'track', trackId: 'track-guitar' },
            statement: 'Keep the guitar narrow',
            rationale: null,
            status: 'accepted',
            sourceRunId: null,
            relatedBatchId: null,
            supersededByDecisionId: null,
            createdAt: 110,
        };
        const locked: ProductionBrief = {
            ...current,
            revision: 1,
            locks: [
                {
                    id: 'lock-vocal-space-decision',
                    scope: { kind: 'decision', decisionId: acceptedDecision.id },
                    statement: 'Keep the accepted guitar-space decision',
                    createdAt: 111,
                },
            ],
            decisions: [acceptedDecision],
            updatedAt: 111,
        };
        expect(
            handleSetProductionBrief.execute({
                type: 'setProductionBrief',
                payload: { expectedRevision: 0, brief: locked },
            })
        ).toEqual({
            status: 'written',
            afterCommit: markDirty,
            afterAmbiguousCommit: markDirty,
        });

        const replacement: ProductionBrief['decisions'][number] = {
            ...acceptedDecision,
            id: 'decision-vocal-space-wide',
            statement: 'Make the guitar wide',
            createdAt: 120,
        };
        const superseded: ProductionBrief = {
            ...locked,
            revision: 2,
            decisions: [
                {
                    ...acceptedDecision,
                    status: 'superseded',
                    supersededByDecisionId: replacement.id,
                },
                replacement,
            ],
            updatedAt: 120,
        };

        expect(
            handleSetProductionBrief.execute({
                type: 'setProductionBrief',
                payload: { expectedRevision: 1, brief: superseded },
            })
        ).toEqual({ status: 'conflict' });
        expect(projectStore.value?.productionBrief).toEqual(locked);
    });

    it('accepts a valid revision when locked intent and scopes were decoded with different key order', () => {
        const current = projectStore.value!.productionBrief;
        const decision: ProductionBrief['decisions'][number] = {
            id: 'decision-order',
            scope: { kind: 'track', trackId: 'track-guitar' },
            statement: 'Keep the guitar narrow',
            rationale: null,
            status: 'accepted',
            sourceRunId: null,
            relatedBatchId: null,
            supersededByDecisionId: null,
            createdAt: 110,
        };
        const locked: ProductionBrief = {
            ...current,
            revision: 1,
            decisions: [decision],
            locks: [
                {
                    id: 'lock-order',
                    scope: { kind: 'decision', decisionId: decision.id },
                    statement: 'Keep it',
                    createdAt: 111,
                },
            ],
            updatedAt: 111,
        };
        expect(
            handleSetProductionBrief.execute({
                type: 'setProductionBrief',
                payload: { expectedRevision: 0, brief: locked },
            })
        ).toEqual({
            status: 'written',
            afterCommit: markDirty,
            afterAmbiguousCommit: markDirty,
        });

        const reordered: ProductionBrief = {
            ...locked,
            revision: 2,
            decisions: [
                {
                    createdAt: 110,
                    supersededByDecisionId: null,
                    relatedBatchId: null,
                    sourceRunId: null,
                    status: 'accepted',
                    rationale: null,
                    statement: 'Keep the guitar narrow',
                    scope: { trackId: 'track-guitar', kind: 'track' },
                    id: 'decision-order',
                },
            ],
            locks: [
                {
                    createdAt: 111,
                    statement: 'Keep it',
                    scope: { decisionId: 'decision-order', kind: 'decision' },
                    id: 'lock-order',
                },
            ],
            updatedAt: 112,
        };

        expect(
            handleSetProductionBrief.execute({
                type: 'setProductionBrief',
                payload: { expectedRevision: 1, brief: reordered },
            })
        ).toEqual({
            status: 'written',
            afterCommit: markDirty,
            afterAmbiguousCommit: markDirty,
        });
    });

    it('persists accepted creative intent through the application Command path', async () => {
        registerHandlerMap(getProjectHandlers());

        const decisionId = await acceptCreativeIntent({
            statement: 'Keep the lead vocal intimate',
            scope: { kind: 'track', trackId: 'track-vocal' },
            rationale: 'Preserve the close performance',
            sourceRunId: 'run-accepted-intent',
            relatedBatchId: 'batch-accepted-intent',
        });

        expect(decisionId).toMatch(/^decision-/);
        const sourceRunLink = projectStore.value?.productionBrief.sourceRunLinks[0];
        expect(sourceRunLink?.id).toMatch(/^source-run-link-/);
        expect(sourceRunLink?.createdAt).toBeTypeOf('number');
        expect(projectStore.value?.productionBrief).toMatchObject({
            revision: 1,
            sourceRunLinks: [{ sourceRunId: 'run-accepted-intent' }],
            decisions: [
                {
                    id: decisionId,
                    scope: { kind: 'track', trackId: 'track-vocal' },
                    statement: 'Keep the lead vocal intimate',
                    rationale: 'Preserve the close performance',
                    status: 'accepted',
                    sourceRunId: 'run-accepted-intent',
                    relatedBatchId: 'batch-accepted-intent',
                    supersededByDecisionId: null,
                },
            ],
        });
    });

    it('replays an approved brief revision without rewriting its locked decision', () => {
        const current = projectStore.value!.productionBrief;
        const next: ProductionBrief = {
            ...current,
            revision: 1,
            decisions: [
                {
                    id: 'decision-drums',
                    scope: { kind: 'track', trackId: 'track-drums' },
                    statement: 'Keep the drums punchy',
                    rationale: null,
                    status: 'locked',
                    sourceRunId: 'run-1',
                    relatedBatchId: 'batch-1',
                    supersededByDecisionId: null,
                    createdAt: 110,
                },
            ],
            updatedAt: 110,
        };
        const action = {
            type: 'setProductionBrief' as const,
            payload: { expectedRevision: 0, brief: next },
        };
        const description = handleSetProductionBrief.describe(action);

        expect(handleSetProductionBrief.execute(action)).toEqual({
            status: 'written',
            afterCommit: markDirty,
            afterAmbiguousCommit: markDirty,
        });
        expect(description.inverseAction).toBeDefined();
        if (description.inverseAction?.type !== 'setProductionBrief') {
            throw new Error('Expected a production brief inverse');
        }
        expect(handleSetProductionBrief.execute(description.inverseAction)).toEqual({
            status: 'written',
            afterCommit: markDirty,
            afterAmbiguousCommit: markDirty,
        });
        expect(projectStore.value?.productionBrief).toMatchObject({
            revision: 2,
            decisions: [],
        });
        expect(description.redoAction).toBeDefined();
        if (description.redoAction?.type !== 'setProductionBrief') {
            throw new Error('Expected a production brief redo');
        }
        expect(handleSetProductionBrief.execute(description.redoAction)).toEqual({
            status: 'written',
            afterCommit: markDirty,
            afterAmbiguousCommit: markDirty,
        });
        expect(projectStore.value?.productionBrief).toMatchObject({
            revision: 3,
            decisions: next.decisions,
        });
    });

    it('uses unforgeable replay authority through Command undo and redo', async () => {
        registerHandlerMap(getProjectHandlers());
        const current = projectStore.value!.productionBrief;
        const next: ProductionBrief = {
            ...current,
            revision: 1,
            locks: [
                {
                    id: 'lock-drums',
                    scope: { kind: 'track', trackId: 'track-drums' },
                    statement: 'Keep drums fixed',
                    createdAt: 110,
                },
            ],
            updatedAt: 110,
        };

        projectStore.set({ ...projectStore.value!, loading: false, dirty: false });
        await executeAppAction({
            type: 'setProductionBrief',
            payload: { expectedRevision: 0, brief: next },
        });
        expect(projectStore.value?.dirty).toBe(true);
        await undo();
        expect(projectStore.value?.productionBrief).toMatchObject({ revision: 2, locks: [] });
        await redo();
        expect(projectStore.value?.productionBrief).toMatchObject({ revision: 3, locks: next.locks });
    });

    describe('an overdub pass of controller rows', () => {
        const overdubOnClip = (clipId: string): AppAction => ({
            type: 'appendOverdubControllers',
            payload: {
                clips: [
                    {
                        clipId,
                        cc: [{ id: 'cc-1', controller: 1, value: 64, beat: 1, channel: 0 }],
                        pitchBend: [{ id: 'bend-1', value: 100, beat: 2, channel: 0 }],
                    },
                ],
            },
        });

        const lockRange = (startBeat: number, endBeat: number): void => {
            const current = projectStore.value!;
            projectStore.set({
                ...current,
                productionBrief: {
                    ...current.productionBrief,
                    locks: [
                        {
                            id: 'lock-range',
                            scope: { kind: 'range', startBeat, endBeat },
                            statement: 'Keep this range',
                            createdAt: 111,
                        },
                    ],
                },
            });
        };

        it('lands in a clip outside every locked range, whatever beat its rows sit at', () => {
            lockRange(0, 4);

            expect(doesProductionBriefAllowActionBatch([overdubOnClip('clip-2')])).toBe(true);
        });

        it('is refused for a clip the locked range covers', () => {
            lockRange(50, 60);

            expect(doesProductionBriefAllowActionBatch([overdubOnClip('clip-2')])).toBe(false);
        });

        it('is refused for a clip a locked range overlaps in part', () => {
            lockRange(55, 70);

            expect(doesProductionBriefAllowActionBatch([overdubOnClip('clip-2')])).toBe(false);
        });

        it('still reads the beats of any other action against the locked range', () => {
            lockRange(0, 4);

            expect(
                doesProductionBriefAllowActionBatch([
                    { type: 'addChordEvent', payload: { beat: 1, root: 0, quality: 'maj7', duration: 1 } },
                ])
            ).toBe(false);
        });
    });

    it('rejects batches that target explicit locks, locked decisions, or nested protected ranges', () => {
        const current = projectStore.value!;
        projectStore.set({
            ...current,
            productionBrief: {
                ...current.productionBrief,
                locks: [
                    {
                        id: 'lock-vocal',
                        scope: { kind: 'object', objectType: 'track', objectId: 'track-vocal' },
                        statement: 'Do not alter the lead vocal',
                        createdAt: 110,
                    },
                    {
                        id: 'lock-chorus',
                        scope: { kind: 'range', startBeat: 32, endBeat: 48 },
                        statement: 'Keep Chorus One arrangement fixed',
                        createdAt: 111,
                    },
                ],
                decisions: [
                    {
                        id: 'decision-vocal-space',
                        scope: { kind: 'track', trackId: 'track-vocal' },
                        statement: 'Keep the lead vocal dry',
                        rationale: null,
                        status: 'locked',
                        sourceRunId: null,
                        relatedBatchId: null,
                        supersededByDecisionId: null,
                        createdAt: 113,
                    },
                ],
            },
        });

        expect(
            doesProductionBriefAllowActionBatch([
                { type: 'setTrackGain', payload: { trackId: 'track-vocal', gain: 0.7, expectedGain: 1 } },
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                {
                    type: 'setProductionBrief',
                    payload: {
                        expectedRevision: current.productionBrief.revision,
                        brief: {
                            ...current.productionBrief,
                            revision: current.productionBrief.revision + 1,
                            locks: [
                                ...current.productionBrief.locks,
                                {
                                    id: 'lock-guitar',
                                    scope: { kind: 'track', trackId: 'track-guitar' },
                                    statement: 'Keep guitar fixed',
                                    createdAt: 114,
                                },
                            ],
                            updatedAt: 114,
                        },
                    },
                },
                { type: 'setTrackGain', payload: { trackId: 'track-guitar', gain: 0.5, expectedGain: 1 } },
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                { type: 'setAutomationLaneEnabled', payload: { laneId: 'lane-drums-gain', enabled: false } },
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                { type: 'removeAutomationPoint', payload: { laneId: 'lane-drums-gain', pointIndex: 0 } },
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([{ type: 'removeMarker', payload: { markerId: 'marker-chorus' } }])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([{ type: 'removeSection', payload: { sectionId: 'section-chorus' } }])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([{ type: 'removeChordEvent', payload: { eventId: 'chord-chorus' } }])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                { type: 'moveChordEvent', payload: { eventId: 'chord-chorus', beat: 60 } },
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                { type: 'removeAdjustmentLayer', payload: { layerId: 'layer-chorus' } },
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                { type: 'moveAdjustmentRegion', payload: { regionId: 'region-chorus', startBeat: 60, endBeat: 68 } },
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                { type: 'createAdjustmentLayer', payload: { name: 'New global layer', effectType: 'volume' } },
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                {
                    type: 'addAdjustmentRegion',
                    payload: { layerId: 'layer-global', startBeat: 60, endBeat: 68 },
                },
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([{ type: 'removeTrack', payload: { trackId: 'track-guitar' } }])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([{ type: 'removeTrack', payload: { trackId: 'track-drums' } }])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([{ type: 'duplicateTrack', payload: { trackId: 'track-guitar' } }])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([{ type: 'duplicateClip', payload: { clipId: 'clip-prechorus' } }])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                { type: 'nudgeClip', payload: { clipId: 'clip-prechorus', beats: 8 } },
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                { type: 'glueClips', payload: { clipIds: ['clip-prechorus', 'clip-2'] } },
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                { type: 'duplicateClipToNextBar', payload: { clipId: 'clip-prechorus' } },
            ])
        ).toBe(false);
        toggleRippleEditing();
        expect(
            doesProductionBriefAllowActionBatch([{ type: 'removeClip', payload: { clipId: 'clip-prechorus' } }])
        ).toBe(false);
        toggleRippleEditing();
        expect(
            doesProductionBriefAllowActionBatch([{ type: 'insertTime', payload: { atBeat: 16, durationBeats: 4 } }])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([{ type: 'deleteTime', payload: { startBeat: 16, endBeat: 20 } }])
        ).toBe(false);
        expect(doesProductionBriefAllowActionBatch([{ type: 'cutClip', payload: undefined }])).toBe(false);
        expect(doesProductionBriefAllowActionBatch([{ type: 'pasteClip', payload: undefined }])).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                {
                    type: 'restoreAutomationLanePoints',
                    payload: {
                        laneId: 'lane-1',
                        points: [{ id: 'point-1', beat: 40, value: 0.7, curve: 'linear', tension: 0.5 }],
                    },
                },
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                { type: 'moveClip', payload: { clipId: 'clip-1', trackId: 'track-drums', startBeat: 30 } },
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                { type: 'trimClipStart', payload: { clipId: 'clip-2', newStartBeat: 30 } },
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                { type: 'trimClipEnd', payload: { clipId: 'clip-1', newEndBeat: 50 } },
            ])
        ).toBe(false);
        function importStemSet(durationSeconds: number): AppAction {
            return {
                type: 'importStemSet',
                payload: {
                    selectionId: 'selection-1',
                    groupName: 'Imported Stems',
                    projectTempo: 120,
                    folderId: 'folder-imported',
                    stems: [
                        {
                            stemId: 'stem-1',
                            sourceName: 'Guitar.wav',
                            role: 'guitar-left',
                            sourceTempo: 120,
                            durationSeconds,
                            sourceBytes: 1024,
                            decodedBytes: 4096,
                            audioBufferId: 'buffer-1',
                            trackId: 'track-imported',
                            trackName: 'Guitar',
                            trackGain: 1,
                            trackPan: 0,
                            clipId: 'clip-imported',
                        },
                    ],
                },
            };
        }
        expect(doesProductionBriefAllowActionBatch([importStemSet(10)])).toBe(true);
        expect(doesProductionBriefAllowActionBatch([importStemSet(20)])).toBe(false);
        projectStore.set({
            ...projectStore.value!,
            productionBrief: {
                ...projectStore.value!.productionBrief,
                locks: [
                    ...projectStore.value!.productionBrief.locks,
                    {
                        id: 'lock-outro-section',
                        scope: { kind: 'section', sectionId: 'section-outro' },
                        statement: 'Keep Outro fixed',
                        createdAt: 116,
                    },
                ],
            },
        });
        expect(
            doesProductionBriefAllowActionBatch([{ type: 'renameClip', payload: { clipId: 'clip-3', name: 'New' } }])
        ).toBe(false);
        projectStore.set({
            ...projectStore.value!,
            productionBrief: {
                ...projectStore.value!.productionBrief,
                locks: [
                    ...projectStore.value!.productionBrief.locks,
                    {
                        id: 'lock-drums-track',
                        scope: { kind: 'track', trackId: 'track-drums' },
                        statement: 'Keep every drum-track descendant fixed',
                        createdAt: 117,
                    },
                ],
            },
        });
        expect(doesProductionBriefAllowActionBatch([{ type: 'removeClip', payload: { clipId: 'clip-1' } }])).toBe(
            false
        );
        expect(
            doesProductionBriefAllowActionBatch([
                { type: 'setAutomationLaneEnabled', payload: { laneId: 'lane-drums-gain', enabled: false } },
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                { type: 'setLayerMix', payload: { layerId: 'layer-global', mix: 0.5 } },
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                { type: 'setTrackGain', payload: { trackId: 'track-guitar', gain: 0.7, expectedGain: 1 } },
            ])
        ).toBe(true);
    });

    describe('a track whose active alternative still stores a clip deleted from the track', () => {
        const lockChorusRange = () => {
            const current = projectStore.value!;
            projectStore.set({
                ...current,
                productionBrief: {
                    ...current.productionBrief,
                    locks: [
                        {
                            id: 'lock-chorus',
                            scope: { kind: 'range', startBeat: 32, endBeat: 48 },
                            statement: 'Keep Chorus One arrangement fixed',
                            createdAt: 111,
                        },
                    ],
                },
            });
        };
        const chorusClip = (id: string, endBeat = 44) => ({
            id,
            trackId: 'track-takes',
            name: id,
            startBeat: 36,
            endBeat,
            type: 'audio' as const,
            color: '#000',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            locked: false,
            muted: false,
        });
        // The stored copy of the active alternative is refreshed only on switch or create.
        const seedTakesTrack = (liveClipIds: string[]) =>
            setTrackStoreState({
                ...structuredClone(defaultTrackState),
                tracks: [
                    {
                        ...createTrack({ id: 'track-takes', name: 'Takes', kind: 'audio' }),
                        clips: liveClipIds.map((id) => chorusClip(id)),
                        activeAlternativeId: 'alt-main',
                        alternatives: [{ id: 'alt-main', name: 'Alternative 1', clips: [chorusClip('clip-deleted')] }],
                    },
                ],
            });

        it('lets the track be removed or duplicated once the clip left the locked range', () => {
            lockChorusRange();
            seedTakesTrack([]);

            expect(
                doesProductionBriefAllowActionBatch([{ type: 'removeTrack', payload: { trackId: 'track-takes' } }])
            ).toBe(true);
            expect(
                doesProductionBriefAllowActionBatch([{ type: 'duplicateTrack', payload: { trackId: 'track-takes' } }])
            ).toBe(true);
        });

        // `clip-wide` runs 36-52, so moving it to start at beat 20 (outside the locked 32-48 on its own
        // beats) only reaches the range through the clip's length, which `findClip` has to supply.
        const seedWideClip = (where: 'live' | 'stale-active-copy') =>
            setTrackStoreState({
                ...structuredClone(defaultTrackState),
                tracks: [
                    {
                        ...createTrack({ id: 'track-takes', name: 'Takes', kind: 'audio' }),
                        clips: where === 'live' ? [chorusClip('clip-wide', 52)] : [],
                        activeAlternativeId: 'alt-main',
                        alternatives: [
                            {
                                id: 'alt-main',
                                name: 'Alternative 1',
                                clips: where === 'stale-active-copy' ? [chorusClip('clip-wide', 52)] : [],
                            },
                        ],
                    },
                ],
            });
        const moveWideClipBeforeRange: AppAction = {
            type: 'moveClip',
            payload: { clipId: 'clip-wide', trackId: 'track-takes', startBeat: 20 },
        };

        it('measures a move by the live clip length and ignores a clip only the stale active copy holds', () => {
            lockChorusRange();

            seedWideClip('live');
            expect(doesProductionBriefAllowActionBatch([moveWideClipBeforeRange])).toBe(false);

            seedWideClip('stale-active-copy');
            expect(doesProductionBriefAllowActionBatch([moveWideClipBeforeRange])).toBe(true);
        });

        it('admits an action naming a clip only the stale active copy holds inside the locked range', () => {
            lockChorusRange();
            const removeClip: AppAction = { type: 'removeClip', payload: { clipId: 'clip-deleted' } };

            seedTakesTrack([]);
            expect(doesProductionBriefAllowActionBatch([removeClip])).toBe(true);

            seedTakesTrack(['clip-deleted']);
            expect(doesProductionBriefAllowActionBatch([removeClip])).toBe(false);
        });

        it('owns the live and parked clips under a track lock, not the clip deleted from the track', () => {
            const current = projectStore.value!;
            projectStore.set({
                ...current,
                productionBrief: {
                    ...current.productionBrief,
                    locks: [
                        {
                            id: 'lock-takes',
                            scope: { kind: 'track', trackId: 'track-takes' },
                            statement: 'Keep the takes track fixed',
                            createdAt: 111,
                        },
                    ],
                },
            });
            setTrackStoreState({
                ...structuredClone(defaultTrackState),
                tracks: [
                    {
                        ...createTrack({ id: 'track-takes', name: 'Takes', kind: 'audio' }),
                        clips: [chorusClip('clip-live')],
                        activeAlternativeId: 'alt-main',
                        alternatives: [
                            { id: 'alt-main', name: 'Alternative 1', clips: [chorusClip('clip-deleted')] },
                            { id: 'alt-parked', name: 'Alternative 2', clips: [chorusClip('clip-parked')] },
                        ],
                    },
                ],
            });
            const removeClip = (clipId: string): AppAction => ({ type: 'removeClip', payload: { clipId } });

            expect(doesProductionBriefAllowActionBatch([removeClip('clip-live')])).toBe(false);
            expect(doesProductionBriefAllowActionBatch([removeClip('clip-parked')])).toBe(false);
            expect(doesProductionBriefAllowActionBatch([removeClip('clip-deleted')])).toBe(true);
        });

        it('still refuses removing or duplicating the track while a live clip sits in the locked range', () => {
            lockChorusRange();
            seedTakesTrack(['clip-live']);

            expect(
                doesProductionBriefAllowActionBatch([{ type: 'removeTrack', payload: { trackId: 'track-takes' } }])
            ).toBe(false);
            expect(
                doesProductionBriefAllowActionBatch([{ type: 'duplicateTrack', payload: { trackId: 'track-takes' } }])
            ).toBe(false);
        });
    });

    it('rejects a range write whose materialized beats overlap a locked range, whatever range form it was asked in', () => {
        const current = projectStore.value!;
        projectStore.set({
            ...current,
            productionBrief: {
                ...current.productionBrief,
                locks: [
                    {
                        id: 'lock-chorus',
                        scope: { kind: 'range', startBeat: 32, endBeat: 48 },
                        statement: 'Keep Chorus One arrangement fixed',
                        createdAt: 111,
                    },
                ],
            },
        });
        const rangeWrite = (
            range: { section: string } | { startBeat: number; endBeat: number },
            resolved: { startBeat: number; endBeat: number }
        ): AppAction => ({
            type: 'automateParameterRange',
            payload: { trackId: 'track-guitar', parameterId: 'gain', range, deltaDb: -6, ...resolved },
        });

        expect(
            doesProductionBriefAllowActionBatch([rangeWrite({ section: 'Chorus' }, { startBeat: 40, endBeat: 56 })])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([
                rangeWrite({ startBeat: 40, endBeat: 56 }, { startBeat: 40, endBeat: 56 }),
            ])
        ).toBe(false);
        expect(
            doesProductionBriefAllowActionBatch([rangeWrite({ section: 'Verse' }, { startBeat: 48, endBeat: 64 })])
        ).toBe(true);
    });

    it('rejects indirect time shifts of track- and object-locked content', () => {
        const current = projectStore.value!;
        projectStore.set({
            ...current,
            productionBrief: {
                ...current.productionBrief,
                locks: [
                    {
                        id: 'lock-guitar-track',
                        scope: { kind: 'track', trackId: 'track-guitar' },
                        statement: 'Keep the guitar timeline fixed',
                        createdAt: 120,
                    },
                    {
                        id: 'lock-chorus-clip',
                        scope: { kind: 'object', objectType: 'clip', objectId: 'clip-chorus' },
                        statement: 'Keep the chorus clip fixed',
                        createdAt: 121,
                    },
                ],
            },
        });

        expect(
            doesProductionBriefAllowActionBatch([{ type: 'insertTime', payload: { atBeat: 16, durationBeats: 4 } }])
        ).toBe(false);
        toggleRippleEditing();
        expect(
            doesProductionBriefAllowActionBatch([{ type: 'removeClip', payload: { clipId: 'clip-prechorus' } }])
        ).toBe(false);

        projectStore.set({
            ...projectStore.value!,
            productionBrief: {
                ...projectStore.value!.productionBrief,
                locks: [
                    {
                        id: 'lock-chorus-marker',
                        scope: { kind: 'object', objectType: 'marker', objectId: 'marker-chorus' },
                        statement: 'Keep the chorus marker fixed',
                        createdAt: 122,
                    },
                ],
            },
        });
        expect(
            doesProductionBriefAllowActionBatch([{ type: 'insertTime', payload: { atBeat: 16, durationBeats: 4 } }])
        ).toBe(false);
        projectStore.set({
            ...projectStore.value!,
            productionBrief: {
                ...projectStore.value!.productionBrief,
                locks: [
                    {
                        id: 'lock-chorus-section',
                        scope: { kind: 'object', objectType: 'section', objectId: 'section-chorus' },
                        statement: 'Keep the chorus section fixed',
                        createdAt: 123,
                    },
                ],
            },
        });
        expect(
            doesProductionBriefAllowActionBatch([{ type: 'insertTime', payload: { atBeat: 16, durationBeats: 4 } }])
        ).toBe(true);
        expect(
            doesProductionBriefAllowActionBatch([{ type: 'deleteTime', payload: { startBeat: 16, endBeat: 20 } }])
        ).toBe(false);
    });

    it('refuses an unrelated action while a lock covers the whole project', () => {
        const addTrack: AppAction = { type: 'addTrack', payload: { name: 'New track', kind: 'audio' } };
        projectStore.set({
            ...projectStore.value!,
            productionBrief: {
                ...projectStore.value!.productionBrief,
                locks: [
                    {
                        id: 'lock-whole-project',
                        scope: { kind: 'project' },
                        statement: 'Freeze the whole arrangement',
                        createdAt: 124,
                    },
                ],
            },
        });
        expect(doesProductionBriefAllowActionBatch([addTrack])).toBe(false);
        projectStore.set({
            ...projectStore.value!,
            productionBrief: {
                ...projectStore.value!.productionBrief,
                locks: [
                    {
                        id: 'lock-drums-track',
                        scope: { kind: 'track', trackId: 'track-drums' },
                        statement: 'Keep the drums as they are',
                        createdAt: 125,
                    },
                ],
            },
        });
        expect(doesProductionBriefAllowActionBatch([addTrack])).toBe(true);
    });

    describe('indirect mutations reaching a track-locked track', () => {
        const lockGuitarTrack = () => {
            projectStore.set({
                ...projectStore.value!,
                productionBrief: {
                    ...projectStore.value!.productionBrief,
                    locks: [
                        {
                            id: 'lock-guitar',
                            scope: { kind: 'track', trackId: 'track-guitar' },
                            statement: 'Keep Guitar unchanged',
                            createdAt: 130,
                        },
                    ],
                },
            });
        };

        it('refuses removing a track hosting a modulator mapped to the locked track, and allows non-removal edits', () => {
            lockGuitarTrack();
            modulationStore.set({
                modulators: [
                    {
                        id: 'mod-drums',
                        name: 'LFO',
                        trackId: 'track-drums',
                        kind: 'lfo',
                        config: { kind: 'lfo', waveform: 'sine', rate: 1, sync: true, phase: 0, depth: 1 },
                        mappings: [
                            {
                                targetTrackId: 'track-guitar',
                                targetDeviceId: 'dev-guitar',
                                targetParamId: 'gain',
                                amount: 0.4,
                            },
                        ],
                        enabled: true,
                    },
                ],
            });

            expect(
                doesProductionBriefAllowActionBatch([{ type: 'removeTrack', payload: { trackId: 'track-drums' } }])
            ).toBe(false);
            expect(
                doesProductionBriefAllowActionBatch([
                    { type: 'setTrackGain', payload: { trackId: 'track-drums', gain: 0.6, expectedGain: 1 } },
                ])
            ).toBe(true);

            modulationStore.set({ modulators: [] });
            expect(
                doesProductionBriefAllowActionBatch([{ type: 'removeTrack', payload: { trackId: 'track-drums' } }])
            ).toBe(true);
        });

        it('refuses removing a track whose automation lane links transitively to a locked track lane', () => {
            lockGuitarTrack();
            setTrackStoreState({
                ...structuredClone(defaultTrackState),
                tracks: [
                    createTrack({ id: 'track-drums', name: 'Drums', kind: 'audio' }),
                    createTrack({ id: 'track-keys', name: 'Keys', kind: 'midi' }),
                    createTrack({ id: 'track-guitar', name: 'Guitar', kind: 'audio' }),
                ],
            });
            automationStore.set({ lanes: [] });
            addAutomationLane('track-drums', 'gain', 'Gain', 'lane-drums');
            addAutomationLane('track-keys', 'gain', 'Gain', 'lane-keys');
            addAutomationLane('track-guitar', 'gain', 'Gain', 'lane-guitar');
            const current = automationStore.value!;
            automationStore.set({
                ...current,
                lanes: current.lanes.map((lane) => {
                    if (lane.id === 'lane-keys') {
                        return { ...lane, linkedLaneId: 'lane-drums' };
                    }
                    if (lane.id === 'lane-guitar') {
                        return { ...lane, linkedLaneId: 'lane-keys' };
                    }
                    return lane;
                }),
            });

            expect(
                doesProductionBriefAllowActionBatch([{ type: 'removeTrack', payload: { trackId: 'track-drums' } }])
            ).toBe(false);
            expect(
                doesProductionBriefAllowActionBatch([
                    { type: 'setTrackGain', payload: { trackId: 'track-drums', gain: 0.5, expectedGain: 1 } },
                ])
            ).toBe(true);
        });

        it('handles cyclic linkedLaneId links on unlocked tracks without hanging and still allows removal', () => {
            lockGuitarTrack();
            setTrackStoreState({
                ...structuredClone(defaultTrackState),
                tracks: [
                    createTrack({ id: 'track-drums', name: 'Drums', kind: 'audio' }),
                    createTrack({ id: 'track-keys', name: 'Keys', kind: 'midi' }),
                    createTrack({ id: 'track-guitar', name: 'Guitar', kind: 'audio' }),
                ],
            });
            automationStore.set({ lanes: [] });
            addAutomationLane('track-drums', 'gain', 'Gain', 'lane-a');
            addAutomationLane('track-keys', 'gain', 'Gain', 'lane-b');
            const current = automationStore.value!;
            automationStore.set({
                ...current,
                lanes: current.lanes.map((lane) => {
                    if (lane.id === 'lane-a') {
                        return { ...lane, linkedLaneId: 'lane-b' };
                    }
                    if (lane.id === 'lane-b') {
                        return { ...lane, linkedLaneId: 'lane-a' };
                    }
                    return lane;
                }),
            });

            expect(
                doesProductionBriefAllowActionBatch([{ type: 'removeTrack', payload: { trackId: 'track-drums' } }])
            ).toBe(true);
        });

        it('allows removing a track hosting a modulator mapped only to an unlocked track', () => {
            lockGuitarTrack();
            setTrackStoreState({
                ...structuredClone(defaultTrackState),
                tracks: [
                    createTrack({ id: 'track-drums', name: 'Drums', kind: 'audio' }),
                    createTrack({ id: 'track-vocals', name: 'Vocals', kind: 'audio' }),
                    createTrack({ id: 'track-guitar', name: 'Guitar', kind: 'audio' }),
                ],
            });
            modulationStore.set({
                modulators: [
                    {
                        id: 'mod-drums-to-vocals',
                        name: 'LFO',
                        trackId: 'track-drums',
                        kind: 'lfo',
                        config: { kind: 'lfo', waveform: 'sine', rate: 1, sync: true, phase: 0, depth: 1 },
                        mappings: [
                            {
                                targetTrackId: 'track-vocals',
                                targetDeviceId: 'dev-vocals',
                                targetParamId: 'gain',
                                amount: 0.4,
                            },
                        ],
                        enabled: true,
                    },
                ],
            });

            expect(
                doesProductionBriefAllowActionBatch([{ type: 'removeTrack', payload: { trackId: 'track-drums' } }])
            ).toBe(true);
        });

        it('refuses chord track edits only when the locked track has followChordTrack enabled', () => {
            lockGuitarTrack();
            const chordActions: AppAction[] = [
                { type: 'addChordEvent', payload: { beat: 0, root: 0, quality: 'major', duration: 4 } },
                { type: 'moveChordEvent', payload: { eventId: 'chord-chorus', beat: 8 } },
                { type: 'updateChordEvent', payload: { eventId: 'chord-chorus', root: 2 } },
                { type: 'removeChordEvent', payload: { eventId: 'chord-chorus' } },
                { type: 'toggleChordTrack', payload: undefined },
                { type: 'clearChordTrack', payload: undefined },
                {
                    type: 'restoreChordTrackState',
                    payload: { expected: { enabled: true, events: [] }, replacement: { enabled: false, events: [] } },
                },
            ];

            setTrackStoreState({
                ...structuredClone(defaultTrackState),
                tracks: [
                    createTrack({ id: 'track-drums', name: 'Drums', kind: 'audio' }),
                    { ...createTrack({ id: 'track-guitar', name: 'Guitar', kind: 'midi' }), followChordTrack: false },
                ],
            });
            for (const action of chordActions) {
                expect(doesProductionBriefAllowActionBatch([action])).toBe(true);
            }

            setTrackStoreState({
                ...structuredClone(defaultTrackState),
                tracks: [
                    createTrack({ id: 'track-drums', name: 'Drums', kind: 'audio' }),
                    { ...createTrack({ id: 'track-guitar', name: 'Guitar', kind: 'midi' }), followChordTrack: true },
                ],
            });
            for (const action of chordActions) {
                expect(doesProductionBriefAllowActionBatch([action])).toBe(false);
            }
        });

        it('refuses chord track edits for an object-locked MIDI clip on a followChordTrack track, and allows audio clips or non-following tracks', () => {
            const lockClip = (clipId: string) => {
                projectStore.set({
                    ...projectStore.value!,
                    productionBrief: {
                        ...projectStore.value!.productionBrief,
                        locks: [
                            {
                                id: `lock-${clipId}`,
                                scope: { kind: 'object', objectType: 'clip', objectId: clipId },
                                statement: `Keep ${clipId} unchanged`,
                                createdAt: 131,
                            },
                        ],
                    },
                });
            };
            const chordActions: AppAction[] = [
                { type: 'addChordEvent', payload: { beat: 0, root: 0, quality: 'major', duration: 4 } },
                { type: 'moveChordEvent', payload: { eventId: 'chord-chorus', beat: 8 } },
                { type: 'updateChordEvent', payload: { eventId: 'chord-chorus', root: 2 } },
                { type: 'removeChordEvent', payload: { eventId: 'chord-chorus' } },
                { type: 'toggleChordTrack', payload: undefined },
                { type: 'clearChordTrack', payload: undefined },
                {
                    type: 'restoreChordTrackState',
                    payload: { expected: { enabled: true, events: [] }, replacement: { enabled: false, events: [] } },
                },
            ];

            setTrackStoreState({
                ...structuredClone(defaultTrackState),
                tracks: [
                    { ...createTrack({ id: 'track-follow', name: 'Follow', kind: 'midi' }), followChordTrack: true },
                    {
                        ...createTrack({ id: 'track-no-follow', name: 'No Follow', kind: 'midi' }),
                        followChordTrack: false,
                    },
                ],
            });
            addClip({
                id: 'clip-midi-follow',
                trackId: 'track-follow',
                name: 'MIDI follow',
                type: 'midi',
                startBeat: 0,
                endBeat: 4,
            });
            addClip({
                id: 'clip-audio-follow',
                trackId: 'track-follow',
                name: 'Audio follow',
                type: 'audio',
                startBeat: 0,
                endBeat: 4,
            });
            addClip({
                id: 'clip-midi-no-follow',
                trackId: 'track-no-follow',
                name: 'MIDI no follow',
                type: 'midi',
                startBeat: 0,
                endBeat: 4,
            });

            lockClip('clip-midi-follow');
            for (const action of chordActions) {
                expect(doesProductionBriefAllowActionBatch([action])).toBe(false);
            }

            lockClip('clip-audio-follow');
            for (const action of chordActions) {
                expect(doesProductionBriefAllowActionBatch([action])).toBe(true);
            }

            lockClip('clip-midi-no-follow');
            for (const action of chordActions) {
                expect(doesProductionBriefAllowActionBatch([action])).toBe(true);
            }
        });
    });
});
