import { expect } from 'vitest';

import { adjustmentLayerStore, type AdjustmentLayer } from '#/modules/Arrangement/stores';
import { createCompGroup } from '#/modules/Arrangement/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { getCommandHandler } from '../getCommandHandler';

import { type Slice1DivergedFixture } from './drumPreviewBranchConflictFixtures';

const ADJUSTMENT_LAYER_CONFLICT_REASON = 'Adjustment-layer state changed after this action was committed';

function makeLiveLayer(overrides?: Partial<AdjustmentLayer>): AdjustmentLayer {
    return {
        id: 'layer-batch-conflict',
        name: 'Conflict Guard Layer',
        effectType: 'eq',
        parameters: [{ name: 'Gain', value: 0, min: -60, max: 12, unit: 'dB' }],
        affectedTrackIds: [],
        insertionIndex: 0,
        regions: [
            {
                id: 'region-batch-conflict',
                startBeat: 0,
                endBeat: 4,
                blend: 1,
                fadeInBeats: 0,
                fadeOutBeats: 0,
            },
        ],
        enabled: true,
        mix: 0.8,
        color: '#336699',
        ...overrides,
    };
}

function toSnapshot(layer: AdjustmentLayer): AdjustmentLayer {
    return structuredClone(layer);
}

function createAdjustmentLayerFixture(
    title: string,
    actionType: Slice1DivergedFixture['actionType'],
    buildAction: (liveLayer: AdjustmentLayer) => AppAction,
    options?: { reason?: string; layerOverrides?: Partial<AdjustmentLayer> }
): Slice1DivergedFixture {
    let saved: typeof adjustmentLayerStore.value = null;
    let seeded: AdjustmentLayer[] = [];
    return {
        title,
        actionType,
        reason: options?.reason,
        createDivergedAction: () => {
            saved = structuredClone(adjustmentLayerStore.value);
            const liveLayer = makeLiveLayer(options?.layerOverrides);
            seeded = [liveLayer];
            adjustmentLayerStore.set({ layers: [structuredClone(liveLayer)] });
            return buildAction(liveLayer);
        },
        verifyRefusalNonEffects: () => {
            expect(adjustmentLayerStore.value?.layers).toEqual(seeded);
        },
        cleanup: () => {
            adjustmentLayerStore.set(saved);
            saved = null;
            seeded = [];
        },
    };
}

function createCompGroupFixture(actionType: 'createCompGroup' | 'discardCreatedCompGroup'): Slice1DivergedFixture {
    const liveGroupId = 'grp-batch-conflict-live';
    const divergedGroupId = 'grp-batch-conflict-diverged';
    let discardedByProbe = false;

    const executeDiscard = (groupId: string) => {
        const action: AppAction = {
            type: 'discardCreatedCompGroup',
            payload: {
                groupId,
                expectedActiveGroupId: groupId,
                replacementActiveGroupId: null,
            },
        };
        return getCommandHandler(action)?.execute(action);
    };

    return {
        title:
            actionType === 'createCompGroup'
                ? 'createCompGroup refuses when expectedActiveGroupId diverges from live comp group state'
                : 'discardCreatedCompGroup refuses when expectedActiveGroupId diverges from live comp group state',
        actionType,
        createDivergedAction: () => {
            discardedByProbe = false;
            expect(createCompGroup('Live Comp Group', [], liveGroupId)).toBe(true);
            if (actionType === 'createCompGroup') {
                return {
                    type: 'createCompGroup',
                    payload: {
                        name: 'Diverged Comp Group',
                        trackIds: [],
                        groupId: divergedGroupId,
                        expectedActiveGroupId: 'grp-stale',
                    },
                };
            }
            return {
                type: 'discardCreatedCompGroup',
                payload: {
                    groupId: liveGroupId,
                    expectedActiveGroupId: 'grp-stale',
                    replacementActiveGroupId: null,
                },
            };
        },
        verifyRefusalNonEffects: () => {
            if (actionType === 'createCompGroup') {
                expect(executeDiscard(divergedGroupId)).toEqual({ status: 'conflict' });
            }
            expect(executeDiscard(liveGroupId)).toEqual({ status: 'written' });
            discardedByProbe = true;
        },
        cleanup: () => {
            if (!discardedByProbe) {
                void executeDiscard(divergedGroupId);
                void executeDiscard(liveGroupId);
            }
            discardedByProbe = false;
        },
    };
}

const staleFingerprint = JSON.stringify([]);

export const BATCH_FEATURE_CONFLICT_FIXTURES: readonly Slice1DivergedFixture[] = [
    createCompGroupFixture('createCompGroup'),
    createCompGroupFixture('discardCreatedCompGroup'),
    createAdjustmentLayerFixture(
        'restoreAdjustmentLayerMutation refuses when expectedLayersFingerprint diverges from live layers',
        'restoreAdjustmentLayerMutation',
        () => ({
            type: 'restoreAdjustmentLayerMutation',
            payload: {
                layers: [],
                expectedLayersFingerprint: staleFingerprint,
                freezeTransitions: [],
            },
        }),
        { reason: ADJUSTMENT_LAYER_CONFLICT_REASON }
    ),
    createAdjustmentLayerFixture(
        'addAdjustmentRegion refuses when expectedLayer diverges from live layer',
        'addAdjustmentRegion',
        (liveLayer) => ({
            type: 'addAdjustmentRegion',
            payload: {
                layerId: liveLayer.id,
                startBeat: 4,
                endBeat: 8,
                regionId: 'region-batch-diverged',
                expectedLayer: { ...toSnapshot(liveLayer), mix: 0.2 },
            },
        }),
        { layerOverrides: { regions: [] } }
    ),
    createAdjustmentLayerFixture(
        'removeAdjustmentRegion refuses when expectedRegion diverges from live region',
        'removeAdjustmentRegion',
        (liveLayer) => ({
            type: 'removeAdjustmentRegion',
            payload: {
                layerId: liveLayer.id,
                regionId: 'region-batch-conflict',
                expectedRegion: {
                    id: 'region-batch-conflict',
                    startBeat: 0,
                    endBeat: 4,
                    blend: 0.25,
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                },
            },
        })
    ),
    createAdjustmentLayerFixture(
        'createAdjustmentLayer refuses when expectedLayersFingerprint diverges from live layers',
        'createAdjustmentLayer',
        () => ({
            type: 'createAdjustmentLayer',
            payload: {
                name: 'Diverged Layer',
                effectType: 'volume',
                layerId: 'layer-batch-diverged',
                expectedLayersFingerprint: staleFingerprint,
            },
        }),
        { reason: ADJUSTMENT_LAYER_CONFLICT_REASON }
    ),
    createAdjustmentLayerFixture(
        'removeAdjustmentLayer refuses when expectedLayersFingerprint diverges from live layers',
        'removeAdjustmentLayer',
        (liveLayer) => ({
            type: 'removeAdjustmentLayer',
            payload: {
                layerId: liveLayer.id,
                expectedLayersFingerprint: staleFingerprint,
            },
        }),
        { reason: ADJUSTMENT_LAYER_CONFLICT_REASON }
    ),
    createAdjustmentLayerFixture(
        'toggleAdjustmentLayer refuses when expectedLayersFingerprint diverges from live layers',
        'toggleAdjustmentLayer',
        (liveLayer) => ({
            type: 'toggleAdjustmentLayer',
            payload: {
                layerId: liveLayer.id,
                expectedLayersFingerprint: staleFingerprint,
            },
        }),
        { reason: ADJUSTMENT_LAYER_CONFLICT_REASON }
    ),
    createAdjustmentLayerFixture(
        'setLayerParameter refuses when expectedLayersFingerprint diverges from live layers',
        'setLayerParameter',
        (liveLayer) => ({
            type: 'setLayerParameter',
            payload: {
                layerId: liveLayer.id,
                paramName: 'Gain',
                value: 6,
                expectedLayersFingerprint: staleFingerprint,
            },
        }),
        { reason: ADJUSTMENT_LAYER_CONFLICT_REASON }
    ),
    createAdjustmentLayerFixture(
        'setLayerMix refuses when expectedLayersFingerprint diverges from live layers',
        'setLayerMix',
        (liveLayer) => ({
            type: 'setLayerMix',
            payload: {
                layerId: liveLayer.id,
                mix: 0.25,
                expectedLayersFingerprint: staleFingerprint,
            },
        }),
        { reason: ADJUSTMENT_LAYER_CONFLICT_REASON }
    ),
    createAdjustmentLayerFixture(
        'moveAdjustmentRegion refuses when expectedLayersFingerprint diverges from live layers',
        'moveAdjustmentRegion',
        () => ({
            type: 'moveAdjustmentRegion',
            payload: {
                regionId: 'region-batch-conflict',
                startBeat: 8,
                endBeat: 12,
                expectedLayersFingerprint: staleFingerprint,
            },
        }),
        { reason: ADJUSTMENT_LAYER_CONFLICT_REASON }
    ),
    createAdjustmentLayerFixture(
        'setLayerFades refuses when expectedLayersFingerprint diverges from live layers',
        'setLayerFades',
        () => ({
            type: 'setLayerFades',
            payload: {
                regionId: 'region-batch-conflict',
                fadeInBeats: 1,
                fadeOutBeats: 1,
                expectedLayersFingerprint: staleFingerprint,
            },
        }),
        { reason: ADJUSTMENT_LAYER_CONFLICT_REASON }
    ),
    createAdjustmentLayerFixture(
        'setLayerAffectedTracks refuses when expectedLayersFingerprint diverges from live layers',
        'setLayerAffectedTracks',
        (liveLayer) => ({
            type: 'setLayerAffectedTracks',
            payload: {
                layerId: liveLayer.id,
                trackIds: ['track-1'],
                expectedLayersFingerprint: staleFingerprint,
            },
        }),
        { reason: ADJUSTMENT_LAYER_CONFLICT_REASON }
    ),
    createAdjustmentLayerFixture(
        'setLayerInsertionIndex refuses when expectedLayersFingerprint diverges from live layers',
        'setLayerInsertionIndex',
        (liveLayer) => ({
            type: 'setLayerInsertionIndex',
            payload: {
                layerId: liveLayer.id,
                insertionIndex: 2,
                expectedLayersFingerprint: staleFingerprint,
            },
        }),
        { reason: ADJUSTMENT_LAYER_CONFLICT_REASON }
    ),
];
