import { change, from, type Doc } from '@automerge/automerge';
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
import { executeAppAction, registerProductionCommandHandlers } from '#/modules/Command/useCases';

import {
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
type PersistedEntity = { deleted?: boolean; value?: Record<string, unknown> };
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
