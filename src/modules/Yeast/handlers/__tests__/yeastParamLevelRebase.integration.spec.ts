import { change, from, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, executeAppActionBatch, registerProductionCommandHandlers } from '#/modules/Command/useCases';

import { setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

// Per-call gate for `applyYeastRuntimeProjection` so tests can hold one call open while a later
// call completes immediately.
type PendingCallGate = { entered: () => void; release: () => void };
const pendingCallGates: PendingCallGate[] = [];
const activeReleases: Array<() => void> = [];

vi.mock('../../engine/yeastRuntime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../engine/yeastRuntime')>()),
    setYeastRuntimeProjection: vi.fn(),
    applyYeastRuntimeProjection: vi.fn(async () => {
        const gate = pendingCallGates.shift();
        if (!gate) {
            return;
        }
        gate.entered();
        await new Promise<void>((resolve) => {
            const release = () => {
                gate.release();
                resolve();
            };
            activeReleases.push(release);
        });
    }),
    getYeastRuntimeStatus: () => 'ready' as const,
    getYeastRuntimeError: () => undefined,
}));

type RootDocument = { yeast?: unknown };
type PersistedEntity = { deleted?: boolean; value?: Record<string, unknown> };
type PersistedRackSlot = {
    racks?: Record<string, { processors?: Record<string, PersistedEntity> }>;
};

const TRACK_B = 'track-b';
const DEVICE_B = 'yeast-b';
const ARP_B = 'arp-b';
const EDITED_RATE = 14;
const PEER_GATE = 0.75;
const PEER_PARAM = 42;
const SECOND_LOCAL_GATE = 0.5;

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

function queueGate(): { entered: Promise<void>; release: () => void } {
    let resolveEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
        resolveEntered = resolve;
    });
    const gate: PendingCallGate = {
        entered: () => resolveEntered(),
        release: () => {},
    };
    pendingCallGates.push(gate);
    return {
        entered,
        release: () => {
            const releaseFn = activeReleases.shift();
            releaseFn?.();
        },
    };
}

describe('Yeast parameter-level rebase during concurrent edits and peer updates', () => {
    let document: Doc<RootDocument>;

    beforeEach(async () => {
        fillActionDispatchRegisteredPorts();
        undoHistoryStore.set({ past: [], future: [] });
        pendingCallGates.length = 0;
        activeReleases.length = 0;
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
            tracks: [midiTrack(TRACK_B, DEVICE_B)],
            selectedTrackId: TRACK_B,
            ghostClips: [],
        });
        yeastStore.hydrate();
        setActiveYeastDevice(null);
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));

        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: ARP_B, type: 'arpeggiator', name: 'Arpeggiator', deviceId: DEVICE_B },
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        while (activeReleases.length > 0) {
            activeReleases.shift()?.();
        }
        pendingCallGates.length = 0;
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('keeps peer param add and other-param edit alongside a held local batch edit', async () => {
        const gate = queueGate();
        const batch = executeAppActionBatch([
            {
                type: 'setYeastProcessorParam',
                payload: { processorId: ARP_B, paramId: 'rate_denom', value: EDITED_RATE, deviceId: DEVICE_B },
            },
        ]);
        await gate.entered;

        document = change(document, (draft) => {
            const slot = draft.yeast as {
                racks: Record<string, { processors: Record<string, { value: { params: Record<string, number> } }> }>;
            };
            const params = slot.racks[DEVICE_B]!.processors[ARP_B]!.value.params;
            params.peer_param = PEER_PARAM;
            params.gate = PEER_GATE;
        });
        yeastStore.hydrate();

        gate.release();
        await batch;
        flushAutomergeStorageWrites();

        const params = persistedParams(document, DEVICE_B, ARP_B);
        expect(params.rate_denom).toBe(EDITED_RATE);
        expect(params.peer_param).toBe(PEER_PARAM);
        expect(params.gate).toBe(PEER_GATE);
    });

    it('keeps a peer tombstone deletion when a held local batch edit commits', async () => {
        const gate = queueGate();
        const batch = executeAppActionBatch([
            {
                type: 'setYeastProcessorParam',
                payload: { processorId: ARP_B, paramId: 'rate_denom', value: EDITED_RATE, deviceId: DEVICE_B },
            },
        ]);
        await gate.entered;

        document = change(document, (draft) => {
            const slot = draft.yeast as {
                racks: Record<string, { processors: Record<string, { deleted: boolean }> }>;
            };
            slot.racks[DEVICE_B]!.processors[ARP_B]!.deleted = true;
        });
        yeastStore.hydrate();

        gate.release();
        await batch;
        flushAutomergeStorageWrites();

        expect(rawProcessorEntity(document, DEVICE_B, ARP_B)?.deleted).toBe(true);
        expect(liveProcessorIds(document, DEVICE_B)).toEqual([]);
    });

    it('keeps both param edits when two overlapping local setYeastProcessorParam actions commit', async () => {
        const firstGate = queueGate();
        const firstEdit = executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { processorId: ARP_B, paramId: 'rate_denom', value: EDITED_RATE, deviceId: DEVICE_B },
        });
        await firstGate.entered;

        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { processorId: ARP_B, paramId: 'gate', value: SECOND_LOCAL_GATE, deviceId: DEVICE_B },
        });

        firstGate.release();
        await firstEdit;
        flushAutomergeStorageWrites();

        const params = persistedParams(document, DEVICE_B, ARP_B);
        expect(params.rate_denom).toBe(EDITED_RATE);
        expect(params.gate).toBe(SECOND_LOCAL_GATE);
    });
});
