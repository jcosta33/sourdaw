import { change, from, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerDeviceStateCopiers } from '#/app/registerDeviceStateCopiers';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { configureInputMonitoringProjectAccess } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, registerProductionCommandHandlers, undo } from '#/modules/Command/useCases';

import { readYeastRack, setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';
import { copyYeastRack } from '../../useCases/copyYeastRack';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

vi.mock('../../engine/yeastRuntime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../engine/yeastRuntime')>()),
    setYeastRuntimeProjection: vi.fn(),
    applyYeastRuntimeProjection: vi.fn(async () => {}),
    getYeastRuntimeStatus: () => 'ready',
    getYeastRuntimeError: () => undefined,
}));

type RootDocument = { yeast?: unknown };
const SOURCE_TRACK_ID = 'source-track';
const SOURCE_DEVICE_ID = 'source-yeast';
const ARP_ID = 'arp-source';

function copyTrack() {
    const copy = trackStore.value?.tracks.find((track) => track.id !== SOURCE_TRACK_ID);
    if (!copy) {
        throw new Error('The duplicate track is not in the store');
    }
    return copy;
}

function copyYeastDeviceId(): string {
    const device = copyTrack().devices.find((candidate) => candidate.type === 'yeast');
    if (!device) {
        throw new Error('The duplicate track holds no Yeast device');
    }
    return device.id;
}

/** The processor types the shared document stores for a device's rack, read from the raw slot. */
function storedProcessorTypes(document: Doc<RootDocument>, deviceId: string): string[] {
    const slot: unknown = document.yeast ?? null;
    if (typeof slot !== 'object' || slot === null || !('racks' in slot)) {
        return [];
    }
    if (typeof slot.racks !== 'object' || slot.racks === null) {
        return [];
    }
    const rack = Object.entries(slot.racks).find(([id]) => id === deviceId)?.[1];
    if (typeof rack !== 'object' || rack === null || !('processors' in rack)) {
        return [];
    }
    if (typeof rack.processors !== 'object' || rack.processors === null) {
        return [];
    }
    return Object.values(rack.processors).flatMap((entity) => {
        if (
            typeof entity !== 'object' ||
            entity === null ||
            !('value' in entity) ||
            ('deleted' in entity && entity.deleted)
        ) {
            return [];
        }
        const { value } = entity;
        if (typeof value !== 'object' || value === null || !('type' in value) || typeof value.type !== 'string') {
            return [];
        }
        return [value.type];
    });
}

type PinMode = 'unpinned' | 'pinned';

// Unpinned is the default state, with no Yeast panel open: the visible rack follows the selected
// track, so duplicating (which selects the copy) moves the projection onto the copy's device.
describe.each<PinMode>(['unpinned', 'pinned'])('duplicating a track that holds a Yeast device (%s)', (pinMode) => {
    let document: Doc<RootDocument>;
    const sourceTrack: ReturnType<typeof createTrack> = {
        ...createTrack({
            id: SOURCE_TRACK_ID,
            initialAlternativeId: 'alt-1',
            name: 'Arp track',
            kind: 'midi',
            withoutDefaultDevice: true,
        }),
        devices: [{ id: SOURCE_DEVICE_ID, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
    };

    beforeEach(async () => {
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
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
        trackStore.set({ tracks: [sourceTrack], selectedTrackId: SOURCE_TRACK_ID, ghostClips: [] });
        registerDeviceStateCopiers();
        setArrangementEventBus({ emit: async () => {} });
        // Redo re-arms input monitoring from committed tracks; this fixture's tracks live in the store.
        configureInputMonitoringProjectAccess({
            captureRootIdentity: () => 'duplicate-track-yeast-rack',
            hasTrack: (trackId) => trackStore.value?.tracks.some((track) => track.id === trackId) ?? false,
            readTrack: (trackId) => trackStore.value?.tracks.find((track) => track.id === trackId) ?? null,
            subscribe: (listener) => trackStore.subscribe(listener),
        });
        yeastStore.hydrate();
        setActiveYeastDevice(pinMode === 'pinned' ? SOURCE_DEVICE_ID : null);
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: ARP_ID, type: 'arpeggiator', name: 'Arpeggiator' },
        });
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { processorId: ARP_ID, paramId: 'rate_denom', value: 14 },
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('gives the copy a rack holding the source processors under fresh processor ids', async () => {
        await executeAppAction({ type: 'duplicateTrack', payload: { trackId: SOURCE_TRACK_ID } });
        flushAutomergeStorageWrites();

        const source = readYeastRack(SOURCE_DEVICE_ID);
        const copy = readYeastRack(copyYeastDeviceId());
        expect(copy.processors).toHaveLength(1);
        expect(copy.processors[0]?.type).toBe('arpeggiator');
        expect(copy.processors[0]?.params?.rate_denom).toBe(14);
        expect(copy.processors[0]?.id).not.toBe(ARP_ID);
        expect(source.processors.map((processor) => processor.id)).toEqual([ARP_ID]);
        expect(storedProcessorTypes(document, copyYeastDeviceId())).toEqual(['arpeggiator']);
    });

    it('keeps the copy and the source independent', async () => {
        await executeAppAction({ type: 'duplicateTrack', payload: { trackId: SOURCE_TRACK_ID } });
        flushAutomergeStorageWrites();
        const copyDeviceId = copyYeastDeviceId();
        const copyProcessorId = readYeastRack(copyDeviceId).processors[0]?.id ?? '';

        if (pinMode === 'pinned') {
            setActiveYeastDevice(copyDeviceId);
        } else {
            await executeAppAction({ type: 'selectTrack', payload: { trackId: copyTrack().id } });
        }
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { processorId: copyProcessorId, paramId: 'rate_denom', value: 4, deviceId: copyDeviceId },
        });
        flushAutomergeStorageWrites();

        expect(readYeastRack(copyDeviceId).processors[0]?.params?.rate_denom).toBe(4);
        expect(readYeastRack(SOURCE_DEVICE_ID).processors[0]?.params?.rate_denom).toBe(14);
    });

    it('undoes the track and its rack as one step and redoes both', async () => {
        const pastBefore = undoHistoryStore.value?.past.length ?? 0;
        await executeAppAction({ type: 'duplicateTrack', payload: { trackId: SOURCE_TRACK_ID } });
        flushAutomergeStorageWrites();
        const copyDeviceId = copyYeastDeviceId();
        const copiedProcessors = structuredClone(readYeastRack(copyDeviceId).processors);
        expect(copiedProcessors).toHaveLength(1);
        expect(undoHistoryStore.value?.past.length).toBe(pastBefore + 1);

        await undo();
        flushAutomergeStorageWrites();
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
        expect(readYeastRack(SOURCE_DEVICE_ID).processors.map((processor) => processor.id)).toEqual([ARP_ID]);
        expect(undoHistoryStore.value?.past.length).toBe(pastBefore);

        await redo();
        flushAutomergeStorageWrites();
        expect(copyYeastDeviceId()).toBe(copyDeviceId);
        expect(readYeastRack(copyDeviceId).processors).toEqual(copiedProcessors);
        expect(storedProcessorTypes(document, copyDeviceId)).toEqual(['arpeggiator']);
    });

    it('empties the copied rack, in the view and in the document, when the copy is rolled back', () => {
        const copyDeviceId = 'copy-yeast';

        const rollback = copyYeastRack(SOURCE_DEVICE_ID, copyDeviceId);
        flushAutomergeStorageWrites();
        expect(storedProcessorTypes(document, copyDeviceId)).toEqual(['arpeggiator']);

        rollback();
        flushAutomergeStorageWrites();

        expect(readYeastRack(copyDeviceId).processors).toEqual([]);
        expect(storedProcessorTypes(document, copyDeviceId)).toEqual([]);
        expect(readYeastRack(SOURCE_DEVICE_ID).processors.map((processor) => processor.id)).toEqual([ARP_ID]);
    });
});
