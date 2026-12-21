import { change, from, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { batchStoreUpdates } from '#/infra/store/createStore';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, selectTrack, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    executeAppAction,
    isAppActionConflictError,
    redo,
    registerProductionCommandHandlers,
    undo,
} from '#/modules/Command/useCases';

import { readYeastRack, setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';
import { publishYeastRuntimeStatus } from '../../useCases/publishYeastRuntimeStatus';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

// The runtime port is the one seam mocked: `applyYeastControlProjection` awaits it, so a gate the
// test holds keeps the edit's storage transaction open while the selection moves.
type RuntimeGateEntry = { resolve: () => void; reject: (error: Error) => void };

const runtimeGate: {
    hold: boolean;
    pending: RuntimeGateEntry[];
    release: (() => void) | null;
    reject: ((error: Error) => void) | null;
    status: 'ready' | 'unavailable';
} = {
    hold: false,
    pending: [],
    release: null,
    reject: null,
    status: 'ready',
};
const enteredResolvers: { resolve: (() => void) | null } = { resolve: null };

vi.mock('../../engine/yeastRuntime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../engine/yeastRuntime')>()),
    setYeastRuntimeProjection: vi.fn(),
    applyYeastRuntimeProjection: vi.fn(async () => {
        if (!runtimeGate.hold) {
            return;
        }
        enteredResolvers.resolve?.();
        await new Promise<void>((resolve, reject) => {
            runtimeGate.release = resolve;
            runtimeGate.reject = reject;
            runtimeGate.pending.push({ resolve, reject });
        });
    }),
    getYeastRuntimeStatus: () => runtimeGate.status,
    getYeastRuntimeError: () => undefined,
}));

type RootDocument = { yeast?: unknown };
type PersistedProcessor = { id: string; type: string; params: unknown };

const TRACK_A = 'track-a';
const TRACK_B = 'track-b';
const DEVICE_A = 'yeast-a';
const DEVICE_B = 'yeast-b';
const CHORD_A = 'chord-a';
const ARP_B = 'arp-b';
const ORIGINAL_RATE = 8;
const FIRST_RATE = 10;
const EDITED_RATE = 14;

function midiTrack(id: string, deviceId: string): ReturnType<typeof createTrack> {
    return {
        ...createTrack({ id, initialAlternativeId: `alt-${id}`, name: id, kind: 'midi', withoutDefaultDevice: true }),
        devices: [{ id: deviceId, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
    };
}

/** The persisted processors of one device's rack, read from the raw Automerge slot (live entries only). */
function persistedRack(document: Doc<RootDocument>, deviceId: string): PersistedProcessor[] {
    const slot = structuredClone(document.yeast) as {
        racks?: Record<string, { processors?: Record<string, { deleted?: boolean; value?: Record<string, unknown> }> }>;
    };
    const processors = slot.racks?.[deviceId]?.processors ?? {};
    return Object.entries(processors)
        .filter(([, entity]) => !entity.deleted && entity.value)
        .map(([id, entity]) => ({ id, type: String(entity.value?.type), params: entity.value?.params }));
}

function persistedRate(document: Doc<RootDocument>, deviceId: string, processorId: string): unknown {
    const entry = persistedRack(document, deviceId).find((processor) => processor.id === processorId);
    return (entry?.params as Record<string, unknown> | undefined)?.rate_denom;
}

describe('a Yeast parameter edit committed while the selection moves to another Yeast track', () => {
    let document: Doc<RootDocument>;
    let rackABefore: PersistedProcessor[];
    let rackBBefore: PersistedProcessor[];
    let pastBefore: number;

    beforeEach(async () => {
        fillActionDispatchRegisteredPorts();
        undoHistoryStore.set({ past: [], future: [] });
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
        runtimeGate.hold = false;
        runtimeGate.pending = [];
        runtimeGate.release = null;
        runtimeGate.reject = null;
        runtimeGate.status = 'ready';
        trackStore.set({
            tracks: [midiTrack(TRACK_A, DEVICE_A), midiTrack(TRACK_B, DEVICE_B)],
            selectedTrackId: TRACK_A,
            ghostClips: [],
        });
        yeastStore.hydrate();
        setActiveYeastDevice(null);
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));

        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: CHORD_A, type: 'chord', name: 'Chord', deviceId: DEVICE_A },
        });
        await executeAppAction({ type: 'selectTrack', payload: { trackId: TRACK_B } });
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: ARP_B, type: 'arpeggiator', name: 'Arpeggiator', deviceId: DEVICE_B },
        });
        flushAutomergeStorageWrites();

        rackABefore = structuredClone(persistedRack(document, DEVICE_A));
        rackBBefore = structuredClone(persistedRack(document, DEVICE_B));
        pastBefore = undoHistoryStore.value?.past.length ?? 0;
    });

    afterEach(() => {
        for (const gate of runtimeGate.pending.splice(0)) {
            gate.resolve();
        }
        runtimeGate.release = null;
        runtimeGate.reject = null;
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    /**
     * Edits B's rate while the runtime projection is held, so the edit's storage transaction stays
     * open; selects A in that window; then releases the projection so the edit commits.
     */
    async function editRateOnBWhileSelectionMovesToA(): Promise<void> {
        runtimeGate.hold = true;
        const entered = new Promise<void>((resolve) => {
            enteredResolvers.resolve = resolve;
        });
        const edit = executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { processorId: ARP_B, paramId: 'rate_denom', value: EDITED_RATE, deviceId: DEVICE_B },
        });
        await entered;
        // The store is written synchronously; only the commit is pending.
        expect(yeastStore.value?.processors.find((processor) => processor.id === ARP_B)?.params?.rate_denom).toBe(
            EDITED_RATE
        );

        selectTrack(TRACK_A);
        expect(trackStore.value?.selectedTrackId).toBe(TRACK_A);

        runtimeGate.hold = false;
        runtimeGate.release?.();
        await edit;
        flushAutomergeStorageWrites();
    }

    it('starts from two racks holding only their own processor', () => {
        expect(rackABefore.map((processor) => processor.id)).toEqual([CHORD_A]);
        expect(rackBBefore.map((processor) => processor.id)).toEqual([ARP_B]);
        expect(persistedRate(document, DEVICE_B, ARP_B)).toBe(ORIGINAL_RATE);
    });

    it('commits the edit to the device it was authored for, with that rack and nothing else', async () => {
        await editRateOnBWhileSelectionMovesToA();

        expect(persistedRack(document, DEVICE_B).map((processor) => processor.id)).toEqual([ARP_B]);
        expect(persistedRate(document, DEVICE_B, ARP_B)).toBe(EDITED_RATE);
    });

    it('leaves the other device rack untouched', async () => {
        await editRateOnBWhileSelectionMovesToA();

        expect(persistedRack(document, DEVICE_A)).toEqual(rackABefore);
    });

    it('records exactly one undo entry for the edit', async () => {
        await editRateOnBWhileSelectionMovesToA();

        expect(undoHistoryStore.value?.past.length).toBe(pastBefore + 1);
    });

    it('undoes and redoes the edit on its own device only', async () => {
        await editRateOnBWhileSelectionMovesToA();

        await undo();
        flushAutomergeStorageWrites();
        expect(persistedRack(document, DEVICE_B)).toEqual(rackBBefore);
        expect(persistedRack(document, DEVICE_A)).toEqual(rackABefore);

        await redo();
        flushAutomergeStorageWrites();
        expect(persistedRate(document, DEVICE_B, ARP_B)).toBe(EDITED_RATE);
        expect(persistedRack(document, DEVICE_B).map((processor) => processor.id)).toEqual([ARP_B]);
        expect(persistedRack(document, DEVICE_A)).toEqual(rackABefore);
    });

    it('shows the pending edit when the selection returns to the edited device before it commits, and keeps a later edit', async () => {
        runtimeGate.hold = true;
        const entered = new Promise<void>((resolve) => {
            enteredResolvers.resolve = resolve;
        });
        const edit = executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { processorId: ARP_B, paramId: 'rate_denom', value: EDITED_RATE, deviceId: DEVICE_B },
        });
        await entered;

        selectTrack(TRACK_A);
        selectTrack(TRACK_B);

        // The edit has not committed: the view must still show what the musician set.
        expect(trackStore.value?.selectedTrackId).toBe(TRACK_B);
        expect(yeastStore.value?.processors[0]?.params?.rate_denom).toBe(EDITED_RATE);
        expect(readYeastRack(DEVICE_B).processors[0]?.params?.rate_denom).toBe(EDITED_RATE);

        runtimeGate.hold = false;
        runtimeGate.release?.();
        await edit;
        flushAutomergeStorageWrites();

        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: 'velocity-b', type: 'velocity', name: 'Velocity', deviceId: DEVICE_B },
        });
        flushAutomergeStorageWrites();

        expect(persistedRack(document, DEVICE_B).map((processor) => processor.id)).toEqual([ARP_B, 'velocity-b']);
        expect(persistedRate(document, DEVICE_B, ARP_B)).toBe(EDITED_RATE);
        expect(persistedRack(document, DEVICE_A)).toEqual(rackABefore);
    });

    it('still shows the pending edit after a runtime-status publish for another device lands in the window', async () => {
        runtimeGate.hold = true;
        const entered = new Promise<void>((resolve) => {
            enteredResolvers.resolve = resolve;
        });
        const edit = executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { processorId: ARP_B, paramId: 'rate_denom', value: EDITED_RATE, deviceId: DEVICE_B },
        });
        await entered;

        selectTrack(TRACK_A);
        // A changed status is a set that leaves the rack as it was: it journals no write, but it is now
        // the newest pending write.
        runtimeGate.status = 'unavailable';
        publishYeastRuntimeStatus(DEVICE_A);
        expect(readYeastRack(DEVICE_B).processors[0]?.params?.rate_denom).toBe(EDITED_RATE);
        selectTrack(TRACK_B);

        expect(yeastStore.value?.processors[0]?.params?.rate_denom).toBe(EDITED_RATE);
        expect(readYeastRack(DEVICE_B).processors[0]?.params?.rate_denom).toBe(EDITED_RATE);

        runtimeGate.hold = false;
        runtimeGate.release?.();
        await edit;
        flushAutomergeStorageWrites();

        expect(persistedRate(document, DEVICE_B, ARP_B)).toBe(EDITED_RATE);
        expect(persistedRack(document, DEVICE_A)).toEqual(rackABefore);
    });

    it('keeps the edited device rack out of the selected device when a peer change hydrates inside the selection batch', async () => {
        // B is the viewed device and holds a pending, uncommitted edit.
        const pending = yeastStore.value?.processors.map((processor) => ({
            ...processor,
            params: { ...processor.params, rate_denom: EDITED_RATE },
        }));
        yeastStore.set({ processors: pending ?? [], uiLevel: 1 });

        batchStoreUpdates(() => {
            // The selection moves to A, but the track-store notification, and so the projection, is
            // deferred to the end of the batch; a peer's change to the yeast slot hydrates meanwhile.
            selectTrack(TRACK_A);
            document = change(document, (draft) => {
                const slot = draft.yeast as { racks: Record<string, unknown> };
                slot.racks['yeast-peer'] = { schemaVersion: 1, processors: {} };
            });
            yeastStore.hydrate();

            // The hydrate does not move the view: it still shows B with its pending edit, and A's rack
            // stays A's own, so a write addressed to A cannot be built from B's processors.
            expect(yeastStore.value?.processors.map((processor) => processor.id)).toEqual([ARP_B]);
            expect(yeastStore.value?.processors[0]?.params?.rate_denom).toBe(EDITED_RATE);
            expect(readYeastRack(DEVICE_A).processors.map((processor) => processor.id)).toEqual([CHORD_A]);
            expect(readYeastRack(DEVICE_B).processors[0]?.params?.rate_denom).toBe(EDITED_RATE);
        });

        // The view follows the selection to A without carrying B's pending rack along.
        expect(yeastStore.value?.processors.map((processor) => processor.id)).toEqual([CHORD_A]);
        expect(readYeastRack(DEVICE_A).processors.map((processor) => processor.id)).toEqual([CHORD_A]);

        // A's rack holds no such processor, so the edit conflicts with the project instead of landing.
        await expect(
            executeAppAction({
                type: 'setYeastProcessorParam',
                payload: { processorId: ARP_B, paramId: 'rate_denom', value: EDITED_RATE, deviceId: DEVICE_A },
            })
        ).rejects.toSatisfy(isAppActionConflictError);
        flushAutomergeStorageWrites();

        expect(persistedRack(document, DEVICE_A)).toEqual(rackABefore);
        expect(persistedRate(document, DEVICE_B, ARP_B)).toBe(EDITED_RATE);
    });

    it('shows the edited value once the selection returns to the edited device', async () => {
        await editRateOnBWhileSelectionMovesToA();

        selectTrack(TRACK_B);

        expect(yeastStore.value?.processors.map((processor) => processor.id)).toEqual([ARP_B]);
        expect(yeastStore.value?.processors[0]?.params?.rate_denom).toBe(EDITED_RATE);
        expect(readYeastRack(DEVICE_B).processors[0]?.params?.rate_denom).toBe(EDITED_RATE);
    });

    it('re-projects the selected device rack after a rolled-back edit and refuses a stale-device edit', async () => {
        runtimeGate.hold = true;
        const entered = new Promise<void>((resolve) => {
            enteredResolvers.resolve = resolve;
        });
        const edit = executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { processorId: ARP_B, paramId: 'rate_denom', value: EDITED_RATE, deviceId: DEVICE_B },
        });
        await entered;

        selectTrack(TRACK_A);

        const runtimeError = new Error('runtime projection failed');
        runtimeGate.reject?.(runtimeError);
        await expect(edit).rejects.toBe(runtimeError);
        flushAutomergeStorageWrites();

        expect(yeastStore.value?.processors.map((processor) => processor.id)).toEqual([CHORD_A]);
        expect(readYeastRack(DEVICE_A).processors.map((processor) => processor.id)).toEqual([CHORD_A]);
        expect(readYeastRack(DEVICE_B).processors.map((processor) => processor.id)).toEqual([ARP_B]);
        expect(persistedRack(document, DEVICE_A)).toEqual(rackABefore);
        expect(persistedRack(document, DEVICE_B)).toEqual(rackBBefore);
        expect(persistedRate(document, DEVICE_B, ARP_B)).toBe(ORIGINAL_RATE);

        runtimeGate.hold = false;
        await expect(
            executeAppAction({
                type: 'setYeastProcessorParam',
                payload: { processorId: ARP_B, paramId: 'rate_denom', value: EDITED_RATE, deviceId: DEVICE_A },
            })
        ).rejects.toSatisfy(isAppActionConflictError);
        flushAutomergeStorageWrites();

        expect(persistedRack(document, DEVICE_A)).toEqual(rackABefore);
        expect(persistedRack(document, DEVICE_B)).toEqual(rackBBefore);
        expect(persistedRate(document, DEVICE_B, ARP_B)).toBe(ORIGINAL_RATE);
    });

    it('re-projects the new device view for every overlapping pending edit after a switch and abort', async () => {
        runtimeGate.hold = true;

        const firstEntered = new Promise<void>((resolve) => {
            enteredResolvers.resolve = resolve;
        });
        const first = executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { processorId: ARP_B, paramId: 'rate_denom', value: FIRST_RATE, deviceId: DEVICE_B },
        });
        await firstEntered;

        const secondEntered = new Promise<void>((resolve) => {
            enteredResolvers.resolve = resolve;
        });
        const second = executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { processorId: ARP_B, paramId: 'rate_denom', value: EDITED_RATE, deviceId: DEVICE_B },
        });
        await secondEntered;

        selectTrack(TRACK_A);

        const runtimeError = new Error('runtime projection failed');
        runtimeGate.pending[1]?.reject(runtimeError);
        await expect(second).rejects.toBe(runtimeError);
        flushAutomergeStorageWrites();

        expect(yeastStore.value?.processors.map((processor) => processor.id)).toEqual([CHORD_A]);
        expect(readYeastRack(DEVICE_A).processors.map((processor) => processor.id)).toEqual([CHORD_A]);
        expect(readYeastRack(DEVICE_B).processors.map((processor) => processor.id)).toEqual([ARP_B]);

        runtimeGate.hold = false;
        runtimeGate.pending[0]?.resolve();
        await first;
        flushAutomergeStorageWrites();

        expect(persistedRate(document, DEVICE_B, ARP_B)).toBe(FIRST_RATE);
        expect(yeastStore.value?.processors.map((processor) => processor.id)).toEqual([CHORD_A]);
        expect(readYeastRack(DEVICE_A).processors.map((processor) => processor.id)).toEqual([CHORD_A]);
        const rackBAfterOlderCommit = persistedRack(document, DEVICE_B);

        await expect(
            executeAppAction({
                type: 'setYeastProcessorParam',
                payload: { processorId: ARP_B, paramId: 'rate_denom', value: EDITED_RATE, deviceId: DEVICE_A },
            })
        ).rejects.toSatisfy(isAppActionConflictError);
        flushAutomergeStorageWrites();

        expect(persistedRack(document, DEVICE_A)).toEqual(rackABefore);
        expect(persistedRack(document, DEVICE_B)).toEqual(rackBAfterOlderCommit);
        expect(persistedRate(document, DEVICE_B, ARP_B)).toBe(FIRST_RATE);
    });
});
