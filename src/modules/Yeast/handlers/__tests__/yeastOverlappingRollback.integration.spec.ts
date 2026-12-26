import { change, clone, from, merge, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    executeAppAction,
    isAppActionConflictError,
    registerProductionCommandHandlers,
} from '#/modules/Command/useCases';

import {
    getActiveYeastDeviceId,
    readYeastRack,
    setActiveYeastDevice,
    writeYeastRackForDevice,
    yeastStore,
    type YeastProcessorInfo,
} from '../../stores/yeastStore';
import { addYeastProcessor } from '../../useCases/addYeastProcessor';
import { reorderYeastProcessor } from '../../useCases/reorderYeastProcessor';
import { setYeastProcessorBypass } from '../../useCases/setYeastProcessorBypass';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

type PendingCallGate = {
    entered: () => void;
    releasePromise: Promise<void>;
};

const pendingCallGates: PendingCallGate[] = [];
const activeResolvers: Array<() => void> = [];

vi.mock('../../engine/yeastRuntime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../engine/yeastRuntime')>()),
    setYeastRuntimeProjection: vi.fn(),
    applyYeastRuntimeProjection: vi.fn(async () => {
        const gate = pendingCallGates.shift();
        if (!gate) {
            return;
        }
        gate.entered();
        await gate.releasePromise;
    }),
    getYeastRuntimeStatus: () => 'ready' as const,
    getYeastRuntimeError: () => undefined,
}));

type RootDocument = { yeast?: unknown };
type PersistedEntity = { deleted?: boolean; order?: number; value?: Record<string, unknown> };
type PersistedRackSlot = {
    racks?: Record<string, { processors?: Record<string, PersistedEntity> }>;
};

const TRACK_A = 'track-a';
const TRACK_B = 'track-b';
const DEVICE_A = 'yeast-a';
const DEVICE_B = 'yeast-b';
const PROC_A0 = 'a0';
const PROC_B0 = 'b0';
const PROC_X1 = 'x1';
const PROC_GHOST = 'ghost';
const EDITED_RATE = 14;
const SECOND_GATE = 0.75;

function midiTrack(id: string, deviceId: string): ReturnType<typeof createTrack> {
    return {
        ...createTrack({ id, initialAlternativeId: `alt-${id}`, name: id, kind: 'midi', withoutDefaultDevice: true }),
        devices: [{ id: deviceId, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
    };
}

function rawProcessorEntity(
    document: Doc<RootDocument>,
    deviceId: string,
    processorId: string
): PersistedEntity | undefined {
    const slot = structuredClone(document.yeast) as PersistedRackSlot | undefined;
    return slot?.racks?.[deviceId]?.processors?.[processorId];
}

function liveProcessorIds(document: Doc<RootDocument>, deviceId: string): string[] {
    const slot = structuredClone(document.yeast) as PersistedRackSlot | undefined;
    const processors = slot?.racks?.[deviceId]?.processors ?? {};
    return Object.entries(processors)
        .filter(([, entity]) => !entity.deleted && entity.value)
        .map(([id]) => id);
}

function persistedParams(document: Doc<RootDocument>, deviceId: string, processorId: string): Record<string, unknown> {
    const entity = rawProcessorEntity(document, deviceId, processorId);
    if (!entity || entity.deleted || !entity.value) {
        throw new Error(`Expected live processor ${processorId} in ${deviceId}`);
    }
    return (entity.value.params ?? {}) as Record<string, unknown>;
}

function viewedProcessors(): YeastProcessorInfo[] {
    const current = yeastStore.value;
    if (!current) {
        throw new Error('Expected a hydrated Yeast store');
    }
    return current.processors;
}

function viewedProcessorIds(): string[] {
    return viewedProcessors().map((entry) => entry.id);
}

function rackProcessorIds(deviceId: string): string[] {
    return readYeastRack(deviceId).processors.map((entry) => entry.id);
}

function queueGate(): { entered: Promise<void>; resolve: () => void; reject: (error: Error) => void } {
    let resolveEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
        resolveEntered = resolve;
    });
    let resolveGate!: () => void;
    let rejectGate!: (error: Error) => void;
    const releasePromise = new Promise<void>((resolve, reject) => {
        resolveGate = resolve;
        rejectGate = reject;
    });
    const gate: PendingCallGate = {
        entered: () => resolveEntered(),
        releasePromise,
    };
    activeResolvers.push(() => resolveGate());
    pendingCallGates.push(gate);
    return {
        entered,
        resolve: () => resolveGate(),
        reject: (error: Error) => rejectGate(error),
    };
}

describe('Yeast overlapping transaction rollback (#8671)', () => {
    let document: Doc<RootDocument>;

    beforeEach(async () => {
        fillActionDispatchRegisteredPorts();
        pendingCallGates.length = 0;
        activeResolvers.length = 0;
        document = from({});
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                document = change(document, (draft) => changeFn(draft as unknown as Record<string, unknown>));
            },
        });
        setArrangementEventBus({ emit: async () => {} });
        trackStore.set({
            tracks: [midiTrack(TRACK_A, DEVICE_A), midiTrack(TRACK_B, DEVICE_B)],
            selectedTrackId: TRACK_A,
            ghostClips: [],
        });
        yeastStore.hydrate();
        setActiveYeastDevice(DEVICE_A);
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));

        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: PROC_A0, type: 'arpeggiator', name: 'A0', deviceId: DEVICE_A },
        });
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: PROC_B0, type: 'arpeggiator', name: 'B0', deviceId: DEVICE_B },
        });
        flushAutomergeStorageWrites();
        undoHistoryStore.set({ past: [], future: [] });
    });

    afterEach(() => {
        while (activeResolvers.length > 0) {
            activeResolvers.shift()?.();
        }
        pendingCallGates.length = 0;
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        clearHandlerRegistry();
        trackStore.set(defaultTrackState);
        undoHistoryStore.set({ past: [], future: [] });
    });

    function addPeerB(): void {
        const peerDocument = change(clone(document), (draft) => {
            const slot = draft.yeast as PersistedRackSlot;
            const processors = slot.racks?.[DEVICE_B]?.processors;
            if (!processors) {
                throw new Error('Expected persisted B rack');
            }
            processors['peer-b'] = {
                deleted: false,
                order: 1,
                value: { id: 'peer-b', type: 'arpeggiator', name: 'Peer B', bypassed: false, params: {} },
            };
        });
        document = merge(document, peerDocument);
    }

    it('drops aborted add x1 when overlapping bypass Y commits after X aborts (viewed device A)', () => {
        const txX = runWithAutomergeStorageTransaction(undefined, () => {
            expect(addYeastProcessor(DEVICE_A, 'arpeggiator', { processorId: PROC_X1, name: 'X1' })).toBe(true);
        });
        const txY = runWithAutomergeStorageTransaction(undefined, () => {
            expect(viewedProcessorIds()).toContain(PROC_X1);
            expect(setYeastProcessorBypass(DEVICE_A, PROC_X1, true)).toBe(true);
            expect(viewedProcessors().find((p) => p.id === PROC_X1)?.bypassed).toBe(true);
        });

        txX.abort();
        txY.commit();
        flushAutomergeStorageWrites();

        expect({
            persisted: liveProcessorIds(document, DEVICE_A),
            store: viewedProcessorIds(),
            rack: rackProcessorIds(DEVICE_A),
        }).toEqual({
            persisted: [PROC_A0],
            store: [PROC_A0],
            rack: [PROC_A0],
        });
    });

    it('drops aborted add x1 when overlapping bypass Y commits before X aborts (viewed device A)', () => {
        const txX = runWithAutomergeStorageTransaction(undefined, () => {
            expect(addYeastProcessor(DEVICE_A, 'arpeggiator', { processorId: PROC_X1, name: 'X1' })).toBe(true);
        });
        const txY = runWithAutomergeStorageTransaction(undefined, () => {
            expect(viewedProcessorIds()).toContain(PROC_X1);
            expect(setYeastProcessorBypass(DEVICE_A, PROC_X1, true)).toBe(true);
            expect(viewedProcessors().find((p) => p.id === PROC_X1)?.bypassed).toBe(true);
        });

        txY.commit();
        txX.abort();
        flushAutomergeStorageWrites();

        expect({
            persisted: liveProcessorIds(document, DEVICE_A),
            store: viewedProcessorIds(),
            rack: rackProcessorIds(DEVICE_A),
        }).toEqual({
            persisted: [PROC_A0],
            store: [PROC_A0],
            rack: [PROC_A0],
        });
    });

    it('drops aborted add x1 when overlapping reorder Y commits after X aborts (viewed device A)', () => {
        const txX = runWithAutomergeStorageTransaction(undefined, () => {
            expect(addYeastProcessor(DEVICE_A, 'arpeggiator', { processorId: PROC_X1, name: 'X1' })).toBe(true);
        });
        const txY = runWithAutomergeStorageTransaction(undefined, () => {
            expect(viewedProcessorIds()).toEqual([PROC_A0, PROC_X1]);
            expect(reorderYeastProcessor(DEVICE_A, 1, 0)).toBe(true);
            expect(viewedProcessorIds()).toEqual([PROC_X1, PROC_A0]);
        });

        txX.abort();
        txY.commit();
        flushAutomergeStorageWrites();

        expect({
            persisted: liveProcessorIds(document, DEVICE_A),
            store: viewedProcessorIds(),
            rack: rackProcessorIds(DEVICE_A),
        }).toEqual({
            persisted: [PROC_A0],
            store: [PROC_A0],
            rack: [PROC_A0],
        });
    });

    it('keeps Y param edit and drops rejected X param edit across overlapping executeAppAction calls', async () => {
        const initialRate = persistedParams(document, DEVICE_A, PROC_A0).rate_denom;
        const gateX = queueGate();
        const gateY = queueGate();

        const actionX = executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_A, processorId: PROC_A0, paramId: 'rate_denom', value: EDITED_RATE },
        });
        await gateX.entered;

        const actionY = executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_A, processorId: PROC_A0, paramId: 'gate', value: SECOND_GATE },
        });
        await gateY.entered;

        gateX.reject(new Error('projection X failed'));
        const outcomeX = await actionX.then(
            () => ({ status: 'resolved' as const }),
            (error: unknown) => ({
                status: 'rejected' as const,
                error: error instanceof Error ? error.message : String(error),
            })
        );

        gateY.resolve();
        const outcomeY = await actionY.then(
            () => ({ status: 'resolved' as const }),
            (error: unknown) => ({
                status: 'rejected' as const,
                error: error instanceof Error ? error.message : String(error),
            })
        );
        flushAutomergeStorageWrites();

        expect(outcomeX.status).toBe('rejected');
        expect(outcomeY.status).toBe('resolved');

        const pParams = persistedParams(document, DEVICE_A, PROC_A0);
        const sParams = viewedProcessors().find((p) => p.id === PROC_A0)?.params ?? {};
        const rParams = readYeastRack(DEVICE_A).processors.find((p) => p.id === PROC_A0)?.params ?? {};

        expect({
            persistedRate: pParams.rate_denom,
            persistedGate: pParams.gate,
            storeRate: sParams.rate_denom,
            storeGate: sParams.gate,
            rackRate: rParams.rate_denom,
            rackGate: rParams.gate,
        }).toEqual({
            persistedRate: initialRate,
            persistedGate: SECOND_GATE,
            storeRate: initialRate,
            storeGate: SECOND_GATE,
            rackRate: initialRate,
            rackGate: SECOND_GATE,
        });
        expect(pParams.rate_denom).not.toBe(EDITED_RATE);
        expect(sParams.rate_denom).not.toBe(EDITED_RATE);
        expect(rParams.rate_denom).not.toBe(EDITED_RATE);

        const past = undoHistoryStore.value?.past ?? [];
        expect(past).toHaveLength(1);
        const entry = past[0];
        expect(entry?.kind).toBe('action');
        if (entry?.kind !== 'action') {
            throw new Error('Expected action undo entry');
        }
        expect(entry.action).toEqual({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_A, processorId: PROC_A0, paramId: 'gate', value: SECOND_GATE },
        });
    });

    it('retains the older same-device value when the newer edit fails', async () => {
        const olderGate = queueGate();
        const newerGate = queueGate();
        const older = executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_A, processorId: PROC_A0, paramId: 'rate_denom', value: 12 },
        });
        await olderGate.entered;
        const newer = executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_A, processorId: PROC_A0, paramId: 'rate_denom', value: EDITED_RATE },
        });
        await newerGate.entered;
        try {
            newerGate.reject(new Error('newer projection failed'));
            await expect(newer).rejects.toThrow('newer projection failed');
            expect(viewedProcessors().find((entry) => entry.id === PROC_A0)?.params?.rate_denom).toBe(12);
            olderGate.resolve();
            await older;
            flushAutomergeStorageWrites();
            expect(persistedParams(document, DEVICE_A, PROC_A0).rate_denom).toBe(12);
        } finally {
            olderGate.resolve();
            newerGate.resolve();
            await Promise.allSettled([older, newer]);
        }
    });

    it('preserves the selected rack when a newer overlapping edit fails', async () => {
        setActiveYeastDevice(null);
        const olderGate = queueGate();
        const newerGate = queueGate();
        const older = executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_A, processorId: PROC_A0, paramId: 'rate_denom', value: 12 },
        });
        let olderSettled = false;
        void older.then(
            () => {
                olderSettled = true;
            },
            () => {
                olderSettled = true;
            }
        );
        await olderGate.entered;
        const newer = executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_A, processorId: PROC_A0, paramId: 'rate_denom', value: EDITED_RATE },
        });
        await newerGate.entered;

        try {
            await executeAppAction({ type: 'selectTrack', payload: { trackId: TRACK_B } });
            expect(trackStore.value?.selectedTrackId).toBe(TRACK_B);
            expect(getActiveYeastDeviceId()).toBe(DEVICE_B);
            expect(viewedProcessorIds()).toEqual([PROC_B0]);

            const runtimeError = new Error('newer projection failed');
            newerGate.reject(runtimeError);
            await expect(newer).rejects.toBe(runtimeError);
            flushAutomergeStorageWrites();
            const afterAbort = {
                view: viewedProcessorIds(),
                rackA: rackProcessorIds(DEVICE_A),
                rackB: rackProcessorIds(DEVICE_B),
                rawA: liveProcessorIds(document, DEVICE_A),
                rawB: liveProcessorIds(document, DEVICE_B),
            };
            expect(olderSettled).toBe(false);
            const foreignOutcome = await executeAppAction({
                type: 'setYeastProcessorParam',
                payload: { deviceId: DEVICE_B, processorId: PROC_A0, paramId: 'rate_denom', value: 8 },
            }).then(
                () => 'admitted',
                (error: unknown) => {
                    if (isAppActionConflictError(error)) {
                        return 'conflict';
                    }
                    return `other: ${String(error)}`;
                }
            );
            flushAutomergeStorageWrites();
            const rawBAfterForeign = liveProcessorIds(document, DEVICE_B);
            const foreignUndo = (undoHistoryStore.value?.past ?? []).some((entry) => {
                if (entry.kind !== 'action' || entry.action.type !== 'setYeastProcessorParam') {
                    return false;
                }
                return entry.action.payload.deviceId === DEVICE_B && entry.action.payload.processorId === PROC_A0;
            });
            olderGate.resolve();
            await older;
            flushAutomergeStorageWrites();
            const olderRate = persistedParams(document, DEVICE_A, PROC_A0).rate_denom;
            await executeAppAction({
                type: 'setYeastProcessorParam',
                payload: { deviceId: DEVICE_B, processorId: PROC_B0, paramId: 'rate_denom', value: 8 },
            });
            flushAutomergeStorageWrites();

            expect({
                afterAbort,
                foreignOutcome,
                rawBAfterForeign,
                foreignUndo,
                olderRate,
                legitimateBRate: persistedParams(document, DEVICE_B, PROC_B0).rate_denom,
                rawBAfterLegitimate: liveProcessorIds(document, DEVICE_B),
            }).toEqual({
                afterAbort: {
                    view: [PROC_B0],
                    rackA: [PROC_A0],
                    rackB: [PROC_B0],
                    rawA: [PROC_A0],
                    rawB: [PROC_B0],
                },
                foreignOutcome: 'conflict',
                rawBAfterForeign: [PROC_B0],
                foreignUndo: false,
                olderRate: 12,
                legitimateBRate: 8,
                rawBAfterLegitimate: [PROC_B0],
            });
        } finally {
            olderGate.resolve();
            newerGate.resolve();
            await Promise.allSettled([older, newer]);
        }
    });

    it.each([false, true])(
        'isolates a pending rack after another rack rolls back (peer hydrate: %s)',
        async (peerHydrate) => {
            const initialA = persistedParams(document, DEVICE_A, PROC_A0).rate_denom;
            const initialB = persistedParams(document, DEVICE_B, PROC_B0).rate_denom;
            const values = [2, 4, 8, 12, 14].filter((value) => value !== initialA && value !== initialB);
            const [bRate, olderRate, newerRate] = values;
            if (bRate === undefined || olderRate === undefined || newerRate === undefined) {
                throw new Error('Expected three distinct rates');
            }
            setActiveYeastDevice(null);
            await executeAppAction({ type: 'selectTrack', payload: { trackId: TRACK_B } });
            const bGate = queueGate();
            const olderGate = queueGate();
            const newerGate = queueGate();
            const bAction = executeAppAction({
                type: 'setYeastProcessorParam',
                payload: { deviceId: DEVICE_B, processorId: PROC_B0, paramId: 'rate_denom', value: bRate },
            });
            await bGate.entered;
            await executeAppAction({ type: 'selectTrack', payload: { trackId: TRACK_A } });
            const older = executeAppAction({
                type: 'setYeastProcessorParam',
                payload: { deviceId: DEVICE_A, processorId: PROC_A0, paramId: 'rate_denom', value: olderRate },
            });
            await olderGate.entered;
            const newer = executeAppAction({
                type: 'setYeastProcessorParam',
                payload: { deviceId: DEVICE_A, processorId: PROC_A0, paramId: 'rate_denom', value: newerRate },
            });
            await newerGate.entered;
            try {
                const outsideRate = readYeastRack(DEVICE_B).processors.find((p) => p.id === PROC_B0)?.params
                    ?.rate_denom;
                let scopedRate: unknown;
                const unrelated = runWithAutomergeStorageTransaction(undefined, () => {
                    scopedRate = readYeastRack(DEVICE_B).processors.find((p) => p.id === PROC_B0)?.params?.rate_denom;
                });
                unrelated.abort();
                await executeAppAction({ type: 'selectTrack', payload: { trackId: TRACK_B } });
                const commandSelectionRate = viewedProcessors().find((p) => p.id === PROC_B0)?.params?.rate_denom;
                await executeAppAction({ type: 'selectTrack', payload: { trackId: TRACK_A } });
                setActiveYeastDevice(DEVICE_B);
                const beforeHydrateRate = viewedProcessors().find((p) => p.id === PROC_B0)?.params?.rate_denom;
                if (peerHydrate) {
                    addPeerB();
                    yeastStore.hydrate();
                }
                const beforeAbortIds = viewedProcessorIds().sort();
                const beforeAbortRate = viewedProcessors().find((p) => p.id === PROC_B0)?.params?.rate_denom;
                const runtimeError = new Error('newer projection failed');
                newerGate.reject(runtimeError);
                await expect(newer).rejects.toBe(runtimeError);
                const viewedRate = viewedProcessors().find((p) => p.id === PROC_B0)?.params?.rate_denom;
                const addressedRate = readYeastRack(DEVICE_B).processors.find((p) => p.id === PROC_B0)?.params
                    ?.rate_denom;
                const afterAbortIds = viewedProcessorIds().sort();
                const rawBeforeSettlement = persistedParams(document, DEVICE_B, PROC_B0).rate_denom;
                setActiveYeastDevice(null);
                const outsideAfterAbort = readYeastRack(DEVICE_B).processors.find((p) => p.id === PROC_B0)?.params
                    ?.rate_denom;
                let scopedAfterAbort: unknown;
                const unrelatedAfterAbort = runWithAutomergeStorageTransaction(undefined, () => {
                    scopedAfterAbort = readYeastRack(DEVICE_B).processors.find((p) => p.id === PROC_B0)?.params
                        ?.rate_denom;
                });
                unrelatedAfterAbort.abort();
                olderGate.resolve();
                await older;
                bGate.resolve();
                await bAction;
                flushAutomergeStorageWrites();
                const expectedIds = peerHydrate ? [PROC_B0, 'peer-b'].sort() : [PROC_B0];
                expect({
                    outsideRate,
                    scopedRate,
                    commandSelectionRate,
                    beforeHydrateRate,
                    beforeAbortIds,
                    beforeAbortRate,
                    viewedRate,
                    addressedRate,
                    afterAbortIds,
                    rawBeforeSettlement,
                    outsideAfterAbort,
                    scopedAfterAbort,
                    rawA: persistedParams(document, DEVICE_A, PROC_A0).rate_denom,
                    rawB: persistedParams(document, DEVICE_B, PROC_B0).rate_denom,
                    finalIds: liveProcessorIds(document, DEVICE_B).sort(),
                }).toEqual({
                    outsideRate: bRate,
                    scopedRate: initialB,
                    commandSelectionRate: initialB,
                    beforeHydrateRate: bRate,
                    beforeAbortIds: expectedIds,
                    beforeAbortRate: bRate,
                    viewedRate: bRate,
                    addressedRate: bRate,
                    afterAbortIds: expectedIds,
                    rawBeforeSettlement: initialB,
                    outsideAfterAbort: bRate,
                    scopedAfterAbort: initialB,
                    rawA: olderRate,
                    rawB: bRate,
                    finalIds: expectedIds,
                });
            } finally {
                bGate.resolve();
                olderGate.resolve();
                newerGate.resolve();
                await Promise.allSettled([bAction, older, newer]);
            }
        }
    );

    it('preserves B pending state after hydration under A and reactivation of B', async () => {
        const initialB = persistedParams(document, DEVICE_B, PROC_B0).rate_denom;
        const rates = [2, 4, 8, 12, 14].filter((value) => value !== initialB);
        const [olderRate, newerRate] = rates;
        if (olderRate === undefined || newerRate === undefined) {
            throw new Error('Expected distinct rates');
        }
        setActiveYeastDevice(DEVICE_B);
        const olderGate = queueGate();
        const newerGate = queueGate();
        const older = executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_B, processorId: PROC_B0, paramId: 'rate_denom', value: olderRate },
        });
        await olderGate.entered;
        const newer = executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_B, processorId: PROC_B0, paramId: 'rate_denom', value: newerRate },
        });
        await newerGate.entered;
        try {
            setActiveYeastDevice(DEVICE_A);
            addPeerB();
            yeastStore.hydrate();
            setActiveYeastDevice(DEVICE_B);
            const runtimeError = new Error('newer B projection failed');
            newerGate.reject(runtimeError);
            await expect(newer).rejects.toBe(runtimeError);
            const viewedRate = viewedProcessors().find((p) => p.id === PROC_B0)?.params?.rate_denom;
            const addressedRate = readYeastRack(DEVICE_B).processors.find((p) => p.id === PROC_B0)?.params?.rate_denom;
            const viewedIds = viewedProcessorIds().sort();
            const rawBefore = persistedParams(document, DEVICE_B, PROC_B0).rate_denom;
            olderGate.resolve();
            await older;
            flushAutomergeStorageWrites();
            expect({
                viewedRate,
                addressedRate,
                viewedIds,
                rawBefore,
                rawAfter: persistedParams(document, DEVICE_B, PROC_B0).rate_denom,
                rawBIds: liveProcessorIds(document, DEVICE_B).sort(),
                rawAIds: liveProcessorIds(document, DEVICE_A),
            }).toEqual({
                viewedRate: olderRate,
                addressedRate: olderRate,
                viewedIds: [PROC_B0, 'peer-b'].sort(),
                rawBefore: initialB,
                rawAfter: olderRate,
                rawBIds: [PROC_B0, 'peer-b'].sort(),
                rawAIds: [PROC_A0],
            });
        } finally {
            olderGate.resolve();
            newerGate.resolve();
            await Promise.allSettled([older, newer]);
        }
    });

    it('drops aborted ghost on B when view switches A->B, unscoped edit mutates ghost and flushes before X aborts', () => {
        const b0 = readYeastRack(DEVICE_B).processors.find((entry) => entry.id === PROC_B0);
        if (!b0) {
            throw new Error('Expected b0 in device B');
        }
        const ghost: YeastProcessorInfo = {
            id: PROC_GHOST,
            type: 'arpeggiator',
            name: 'Ghost',
            bypassed: false,
            params: b0.params,
        };

        const txX = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(DEVICE_B, [b0, ghost]);
        });

        setActiveYeastDevice(DEVICE_B);
        const visibleOnB = viewedProcessors();
        const ghostSeen = visibleOnB.some((entry) => entry.id === PROC_GHOST);
        expect(ghostSeen).toBe(true);
        const updatedProcessors = visibleOnB.map((entry) => {
            if (entry.id !== PROC_GHOST) {
                return entry;
            }
            const nextParams: Record<string, number> = { rate_denom: EDITED_RATE };
            if (entry.params) {
                Object.assign(nextParams, entry.params, { rate_denom: EDITED_RATE });
            }
            return { ...entry, params: nextParams };
        });
        const currentStore = yeastStore.value ?? { processors: [], uiLevel: 1 };
        yeastStore.set({
            ...currentStore,
            processors: updatedProcessors,
        });
        expect(viewedProcessors().find((p) => p.id === PROC_GHOST)?.params?.rate_denom).toBe(EDITED_RATE);
        flushAutomergeStorageWrites();

        txX.abort();
        flushAutomergeStorageWrites();

        expect({
            persisted: liveProcessorIds(document, DEVICE_B),
            store: viewedProcessorIds(),
            rack: rackProcessorIds(DEVICE_B),
        }).toEqual({
            persisted: [PROC_B0],
            store: [PROC_B0],
            rack: [PROC_B0],
        });
    });

    it('drops aborted ghost on B when view switches A->B, unscoped edit mutates ghost and X aborts before flush', () => {
        const b0 = readYeastRack(DEVICE_B).processors.find((entry) => entry.id === PROC_B0);
        if (!b0) {
            throw new Error('Expected b0 in device B');
        }
        const ghost: YeastProcessorInfo = {
            id: PROC_GHOST,
            type: 'arpeggiator',
            name: 'Ghost',
            bypassed: false,
            params: b0.params,
        };

        const txX = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(DEVICE_B, [b0, ghost]);
        });

        setActiveYeastDevice(DEVICE_B);
        const visibleOnB = viewedProcessors();
        const ghostSeen = visibleOnB.some((entry) => entry.id === PROC_GHOST);
        expect(ghostSeen).toBe(true);
        const updatedProcessors = visibleOnB.map((entry) => {
            if (entry.id !== PROC_GHOST) {
                return entry;
            }
            const nextParams: Record<string, number> = { rate_denom: EDITED_RATE };
            if (entry.params) {
                Object.assign(nextParams, entry.params, { rate_denom: EDITED_RATE });
            }
            return { ...entry, params: nextParams };
        });
        const currentStore = yeastStore.value ?? { processors: [], uiLevel: 1 };
        yeastStore.set({
            ...currentStore,
            processors: updatedProcessors,
        });
        expect(viewedProcessors().find((p) => p.id === PROC_GHOST)?.params?.rate_denom).toBe(EDITED_RATE);

        txX.abort();
        flushAutomergeStorageWrites();

        expect({
            persisted: liveProcessorIds(document, DEVICE_B),
            store: viewedProcessorIds(),
            rack: rackProcessorIds(DEVICE_B),
        }).toEqual({
            persisted: [PROC_B0],
            store: [PROC_B0],
            rack: [PROC_B0],
        });
    });
});
