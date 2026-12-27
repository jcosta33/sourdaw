import { vi, afterEach, beforeEach, describe, expect, it } from 'vitest';

const notifyUserMock = vi.hoisted(() => vi.fn());
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: notifyUserMock }));

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { clearHandlerRegistry, getHandlerMap, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, executeAppActionBatch, redo, undo } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { type AdjustmentLayerSnapshot } from '../../../events/arrangementClipSnapshots';
import { createTrack } from '../../../models/Track';
import { adjustmentLayerStore, type AdjustmentLayer } from '../../../stores/adjustmentLayer';
import { type CompGroupEntry, groupCompingStore } from '../../../stores/groupComping';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

function makeLayer(overrides: Partial<AdjustmentLayer> = {}): AdjustmentLayer {
    return {
        id: 'layer-1',
        name: 'Volume layer',
        effectType: 'volume',
        parameters: [{ name: 'Gain', value: 0, min: -60, max: 12, unit: 'dB' }],
        affectedTrackIds: ['track-a'],
        insertionIndex: 0,
        regions: [
            {
                id: 'region-1',
                startBeat: 0,
                endBeat: 4,
                blend: 1,
                fadeInBeats: 0,
                fadeOutBeats: 0,
            },
        ],
        enabled: true,
        mix: 0.25,
        color: '#fff',
        ...overrides,
    };
}

function makeGroup(id: string, overrides: Partial<CompGroupEntry> = {}): CompGroupEntry {
    return {
        id,
        name: id,
        trackIds: [],
        takeSets: [],
        activeTakeSetId: null,
        compRegions: [],
        createdAt: '2024-01-01T00:00:00.000Z',
        ...overrides,
    };
}

function getLayers(): AdjustmentLayer[] {
    return adjustmentLayerStore.value?.layers ?? [];
}

function getGroups() {
    const state = groupCompingStore.value;
    if (!state) {
        throw new Error('Expected initialized groupCompingStore');
    }
    return state;
}

describe('batchFeature conflict guards integration (#8414 slice 4d)', () => {
    let savedLayers: typeof adjustmentLayerStore.value = null;
    let savedGroups: typeof groupCompingStore.value = null;
    let savedTracks: typeof trackStore.value = null;

    beforeEach(() => {
        savedLayers = structuredClone(adjustmentLayerStore.value);
        savedGroups = structuredClone(groupCompingStore.value);
        savedTracks = structuredClone(trackStore.value);

        fillActionDispatchRegisteredPorts();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();

        trackStore.set({
            tracks: [createTrack({ id: 'track-a', name: 'Track A', kind: 'audio' })],
            selectedTrackId: null,
            ghostClips: [],
        });
        adjustmentLayerStore.set({ layers: [makeLayer()] });
        groupCompingStore.set({ groups: [], activeGroupId: null, defaultCrossfade: 0.125 });
        notifyUserMock.mockClear();
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        adjustmentLayerStore.set(savedLayers);
        groupCompingStore.set(savedGroups);
        trackStore.set(savedTracks);
    });

    describe('comp group undo and redo step-over', () => {
        it('steps over a conflicted discardCreatedCompGroup onto an earlier unconflicted comp group undo', async () => {
            await executeAppAction({
                type: 'createCompGroup',
                payload: { name: 'Group 1', trackIds: [], groupId: 'grp-1' },
            });
            await executeAppAction({
                type: 'createCompGroup',
                payload: { name: 'Group 2', trackIds: [], groupId: 'grp-2' },
            });
            expect(getGroups().activeGroupId).toBe('grp-2');

            // Peer switches activeGroupId back to grp-1, making grp-2's inverse conflict
            // while leaving grp-1's inverse valid and eligible for step-over.
            const state = getGroups();
            groupCompingStore.set({ ...state, activeGroupId: 'grp-1' });

            const result = await undo();
            expect(result).toEqual({ headConsumed: false });
            expect(getGroups().groups.map((group) => group.id)).toEqual(['grp-2']);
            expect(getGroups().activeGroupId).toBeNull();
            expect(notifyUserMock).toHaveBeenCalledWith(expect.stringContaining('Skipped'), 'warning');
        });

        it('steps over a conflicted createCompGroup redo when activeGroupId changed', async () => {
            // Undo pops LIFO so future[0] is createCompGroup and future[1] is setLayerMix.
            await executeAppAction({
                type: 'createCompGroup',
                payload: { name: 'Group 1', trackIds: [], groupId: 'grp-1' },
            });
            await executeAppAction({
                type: 'setLayerMix',
                payload: { layerId: 'layer-1', mix: 0.75 },
            });

            await undo();
            await undo();
            expect(getLayers()[0]?.mix).toBe(0.25);
            expect(getGroups().activeGroupId).toBeNull();

            groupCompingStore.set({
                ...getGroups(),
                groups: [makeGroup('grp-peer')],
                activeGroupId: 'grp-peer',
            });

            await redo();
            expect(getLayers()[0]?.mix).toBe(0.75);
            expect(getGroups().groups.map((group) => group.id)).toEqual(['grp-peer']);
            expect(getGroups().activeGroupId).toBe('grp-peer');
            expect(notifyUserMock).toHaveBeenCalledWith(expect.stringContaining('Skipped'), 'warning');
        });

        it('steps over a conflicted createCompGroup redo when groupId already exists', async () => {
            // Undo pops LIFO so future[0] is createCompGroup and future[1] is setLayerMix.
            await executeAppAction({
                type: 'createCompGroup',
                payload: { name: 'Group 1', trackIds: [], groupId: 'grp-1' },
            });
            await executeAppAction({
                type: 'setLayerMix',
                payload: { layerId: 'layer-1', mix: 0.6 },
            });

            await undo();
            await undo();

            // Same activeGroupId (null), but grp-1 already exists from a peer write.
            groupCompingStore.set({
                ...getGroups(),
                groups: [makeGroup('grp-1', { name: 'Peer Group 1' })],
                activeGroupId: null,
            });

            await redo();
            expect(getLayers()[0]?.mix).toBe(0.6);
            expect(getGroups().groups).toEqual([makeGroup('grp-1', { name: 'Peer Group 1' })]);
            expect(notifyUserMock).toHaveBeenCalledWith(expect.stringContaining('Skipped'), 'warning');
        });
    });

    describe('adjustment layer undo and redo step-over', () => {
        const adjustmentCases: Array<{ label: string; action: AppAction }> = [
            {
                label: 'createAdjustmentLayer',
                action: { type: 'createAdjustmentLayer', payload: { name: 'Created', effectType: 'volume' } },
            },
            {
                label: 'setLayerMix',
                action: { type: 'setLayerMix', payload: { layerId: 'layer-1', mix: 0.8 } },
            },
            {
                label: 'setLayerParameter',
                action: { type: 'setLayerParameter', payload: { layerId: 'layer-1', paramName: 'Gain', value: 6 } },
            },
            {
                label: 'moveAdjustmentRegion',
                action: {
                    type: 'moveAdjustmentRegion',
                    payload: { regionId: 'region-1', startBeat: 2, endBeat: 6 },
                },
            },
        ];

        it.each(adjustmentCases)(
            'steps over conflicted $label undo onto an earlier unconflicted comp group undo',
            async ({ action }) => {
                await executeAppAction({
                    type: 'createCompGroup',
                    payload: { name: 'Base Group', trackIds: [], groupId: 'grp-base' },
                });
                await executeAppAction(structuredClone(action));

                adjustmentLayerStore.set({
                    layers: getLayers().map((layer) =>
                        layer.id === 'layer-1' ? { ...layer, name: 'Peer Rename' } : layer
                    ),
                });

                const result = await undo();
                expect(result).toEqual({ headConsumed: false });
                expect(getLayers()[0]?.name).toBe('Peer Rename');
                expect(getGroups().groups).toEqual([]);
                expect(getGroups().activeGroupId).toBeNull();
                expect(undoHistoryStore.value?.past).toHaveLength(1);
                expect(notifyUserMock).toHaveBeenCalledWith(expect.stringContaining('Skipped'), 'warning');
            }
        );

        it.each(adjustmentCases)(
            'steps over conflicted $label redo onto an earlier unconflicted comp group redo',
            async ({ action }) => {
                // Undo pops LIFO so future[0] is the adjustment-layer action and future[1] is grp-base.
                await executeAppAction(structuredClone(action));
                await executeAppAction({
                    type: 'createCompGroup',
                    payload: { name: 'Base Group', trackIds: [], groupId: 'grp-base' },
                });

                await undo();
                await undo();
                expect(getGroups().groups).toEqual([]);

                adjustmentLayerStore.set({
                    layers: getLayers().map((layer) =>
                        layer.id === 'layer-1' ? { ...layer, name: 'Peer Rename' } : layer
                    ),
                });

                const layersBeforeRedo = structuredClone(getLayers());
                await redo();
                expect(getLayers()).toEqual(layersBeforeRedo);
                expect(getGroups().groups.map((group) => group.id)).toEqual(['grp-base']);
                expect(getGroups().activeGroupId).toBe('grp-base');
                expect(notifyUserMock).toHaveBeenCalledWith(expect.stringContaining('Skipped'), 'warning');
            }
        );

        it('keeps the exact minted layerId on createAdjustmentLayer redoAction', async () => {
            adjustmentLayerStore.set({ layers: [] });

            await executeAppAction({
                type: 'createAdjustmentLayer',
                payload: { name: 'Minted Layer', effectType: 'volume' },
            });
            const created = getLayers()[0];
            if (!created) {
                throw new Error('Expected created adjustment layer');
            }

            const entry = undoHistoryStore.value?.past[0];
            expect(entry).toMatchObject({
                kind: 'action',
                redoAction: {
                    type: 'createAdjustmentLayer',
                    payload: { layerId: created.id },
                },
            });

            await undo();
            expect(getLayers()).toEqual([]);

            await redo();
            expect(getLayers()).toEqual([created]);
        });
    });

    describe('atomic-batch compensation (requireCompensation: true)', () => {
        it('commits valid createCompGroup and reports conflicted when expectedActiveGroupId or groupId diverges', async () => {
            const valid = await executeAppActionBatch(
                [
                    {
                        type: 'createCompGroup',
                        payload: {
                            name: 'Batch Group',
                            trackIds: [],
                            groupId: 'grp-batch',
                            expectedActiveGroupId: null,
                        },
                    },
                ],
                { requireCompensation: true }
            );
            expect(valid.status).toBe('committed');
            expect(getGroups().activeGroupId).toBe('grp-batch');

            const divergedActive = await executeAppActionBatch(
                [
                    {
                        type: 'createCompGroup',
                        payload: {
                            name: 'Diverged Active',
                            trackIds: [],
                            groupId: 'grp-other',
                            expectedActiveGroupId: null,
                        },
                    },
                ],
                { requireCompensation: true }
            );
            expect(divergedActive.status).toBe('conflicted');
            expect(getGroups().groups.map((group) => group.id)).toEqual(['grp-batch']);

            const duplicateId = await executeAppActionBatch(
                [
                    {
                        type: 'createCompGroup',
                        payload: {
                            name: 'Duplicate ID',
                            trackIds: [],
                            groupId: 'grp-batch',
                            expectedActiveGroupId: 'grp-batch',
                        },
                    },
                ],
                { requireCompensation: true }
            );
            expect(duplicateId.status).toBe('conflicted');
            expect(getGroups().groups.map((group) => group.id)).toEqual(['grp-batch']);
        });

        it('commits valid guarded addAdjustmentRegion and reports conflicted on diverged expectedLayer', async () => {
            const snapshot = structuredClone(getLayers()[0]!) as AdjustmentLayerSnapshot;

            const valid = await executeAppActionBatch(
                [
                    {
                        type: 'addAdjustmentRegion',
                        payload: {
                            layerId: snapshot.id,
                            startBeat: 4,
                            endBeat: 8,
                            regionId: 'region-batch-add',
                            expectedLayer: snapshot,
                        },
                    },
                ],
                { requireCompensation: true }
            );
            expect(valid.status).toBe('committed');
            expect(getLayers()[0]?.regions.map((region) => region.id)).toContain('region-batch-add');

            const diverged = await executeAppActionBatch(
                [
                    {
                        type: 'addAdjustmentRegion',
                        payload: {
                            layerId: snapshot.id,
                            startBeat: 8,
                            endBeat: 12,
                            regionId: 'region-batch-diverged',
                            expectedLayer: { ...snapshot, mix: 0.99 },
                        },
                    },
                ],
                { requireCompensation: true }
            );
            expect(diverged.status).toBe('conflicted');
            expect(getLayers()[0]?.regions.map((region) => region.id)).not.toContain('region-batch-diverged');
        });

        it('commits valid guarded removeAdjustmentRegion and reports conflicted on diverged expectedRegion', async () => {
            const region = getLayers()[0]!.regions[0]!;

            const valid = await executeAppActionBatch(
                [
                    {
                        type: 'removeAdjustmentRegion',
                        payload: {
                            layerId: 'layer-1',
                            regionId: region.id,
                            expectedRegion: region,
                        },
                    },
                ],
                { requireCompensation: true }
            );
            expect(valid.status).toBe('committed');
            expect(getLayers()[0]?.regions).toEqual([]);

            adjustmentLayerStore.set({ layers: [makeLayer()] });
            const diverged = await executeAppActionBatch(
                [
                    {
                        type: 'removeAdjustmentRegion',
                        payload: {
                            layerId: 'layer-1',
                            regionId: region.id,
                            expectedRegion: { ...region, blend: 0.25 },
                        },
                    },
                ],
                { requireCompensation: true }
            );
            expect(diverged.status).toBe('conflicted');
            expect(getLayers()[0]?.regions).toEqual([region]);
        });

        it('commits, undoes, and redoes a grouped batch of sequential createCompGroup actions', async () => {
            const committed = await executeAppActionBatch(
                [
                    {
                        type: 'createCompGroup',
                        payload: {
                            name: 'Group A',
                            trackIds: [],
                            groupId: 'grp-batch-a',
                            expectedActiveGroupId: null,
                        },
                    },
                    {
                        type: 'createCompGroup',
                        payload: {
                            name: 'Group B',
                            trackIds: [],
                            groupId: 'grp-batch-b',
                            expectedActiveGroupId: 'grp-batch-a',
                        },
                    },
                ],
                { requireCompensation: true, groupId: 'grp-batch-unit' }
            );
            expect(committed.status).toBe('committed');
            expect(getGroups().groups.map((group) => group.id)).toEqual(['grp-batch-a', 'grp-batch-b']);
            expect(getGroups().activeGroupId).toBe('grp-batch-b');

            await undo();
            expect(getGroups().groups).toEqual([]);
            expect(getGroups().activeGroupId).toBeNull();

            await redo();
            expect(getGroups().groups.map((group) => group.id)).toEqual(['grp-batch-a', 'grp-batch-b']);
            expect(getGroups().activeGroupId).toBe('grp-batch-b');
        });
    });

    describe('dual-route union precedent (slipClipContent rule)', () => {
        it('keeps addAdjustmentRegion and removeAdjustmentRegion unflagged while guarded routes refuse and manual inverses flag conflict', async () => {
            const liveLayer = getLayers()[0]!;
            const liveRegion = liveLayer.regions[0]!;
            const snapshot = structuredClone(liveLayer) as AdjustmentLayerSnapshot;

            const manualAdd: AppAction = {
                type: 'addAdjustmentRegion',
                payload: { layerId: liveLayer.id, startBeat: 4, endBeat: 8 },
            };
            const manualRemove: AppAction = {
                type: 'removeAdjustmentRegion',
                payload: { layerId: liveLayer.id, regionId: liveRegion.id },
            };
            const guardedAdd: AppAction = {
                type: 'addAdjustmentRegion',
                payload: {
                    layerId: liveLayer.id,
                    startBeat: 4,
                    endBeat: 8,
                    regionId: 'region-union-diverged',
                    expectedLayer: { ...snapshot, mix: 0.99 },
                },
            };
            const guardedRemove: AppAction = {
                type: 'removeAdjustmentRegion',
                payload: {
                    layerId: liveLayer.id,
                    regionId: liveRegion.id,
                    expectedRegion: { ...liveRegion, blend: 0.25 },
                },
            };

            const handlerMap = getHandlerMap();
            const addHandler = handlerMap.addAdjustmentRegion;
            const removeHandler = handlerMap.removeAdjustmentRegion;
            expect(addHandler?.canReportConflict).not.toBe(true);
            expect(removeHandler?.canReportConflict).not.toBe(true);

            const manualInverse = addHandler?.describe(manualAdd).inverseAction;
            expect(manualInverse?.type).toBe('restoreAdjustmentLayerMutation');
            expect(removeHandler?.describe(manualRemove).inverseAction?.type).toBe('restoreAdjustmentLayerMutation');
            expect(handlerMap.restoreAdjustmentLayerMutation?.canReportConflict).toBe(true);

            expect(
                addHandler?.canReapplyAfterDivergence?.(
                    {
                        type: 'addAdjustmentRegion',
                        payload: { layerId: liveLayer.id, startBeat: 4, endBeat: 8, expectedLayer: snapshot },
                    },
                    { actions: [], actionIndex: 0 }
                )
            ).toBe(false);
            expect(
                addHandler?.canReapplyAfterDivergence?.(
                    {
                        type: 'addAdjustmentRegion',
                        payload: {
                            layerId: liveLayer.id,
                            startBeat: 4,
                            endBeat: 8,
                            regionId: '',
                            expectedLayer: snapshot,
                        },
                    },
                    { actions: [], actionIndex: 0 }
                )
            ).toBe(false);
            expect(addHandler?.canReapplyAfterDivergence?.(guardedAdd, { actions: [], actionIndex: 0 })).toBe(true);

            expect(await addHandler?.execute(guardedAdd)).toEqual({ status: 'conflict' });
            expect(await removeHandler?.execute(guardedRemove)).toEqual({ status: 'conflict' });
            expect(getLayers()).toEqual([liveLayer]);
        });
    });
});
