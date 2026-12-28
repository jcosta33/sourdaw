import { change, from, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { initYeastRackReachability } from '#/app/initYeastRackReachability';
import { registerDeviceStateCopiers } from '#/app/registerDeviceStateCopiers';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { configureInputMonitoringProjectAccess } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    pushUndoEntry,
    redo,
    registerProductionCommandHandlers,
    undo,
} from '#/modules/Command/useCases';
import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';
import { getScopedGrooveConsumerId } from '#/modules/MIDI/useCases';

import { readYeastRack, setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';
import { YEAST_GROOVE_OWNER_ID } from '../getYeastGrooveAssignment';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

vi.mock('../../engine/yeastRuntime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../engine/yeastRuntime')>()),
    setYeastRuntimeProjection: vi.fn(),
    applyYeastRuntimeProjection: vi.fn(async () => {}),
    getYeastRuntimeStatus: () => 'ready',
    getYeastRuntimeError: () => undefined,
}));

type RootDocument = { yeast?: unknown };

const TRACK_ID = 'prune-track';
const DEVICE_ID = 'prune-yeast';
const OTHER_TRACK_ID = 'prune-other-track';
const OTHER_DEVICE_ID = 'prune-other-yeast';
const GROOVE_ID = 'groove-prune';
const CONSUMER_ID = getScopedGrooveConsumerId({ ownerId: YEAST_GROOVE_OWNER_ID, localId: GROOVE_ID });

function yeastTrack(): ReturnType<typeof createTrack> {
    return {
        ...createTrack({
            id: TRACK_ID,
            initialAlternativeId: 'alt-1',
            name: 'Prune track',
            kind: 'midi',
            withoutDefaultDevice: true,
        }),
        devices: [{ id: DEVICE_ID, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
    };
}

function otherYeastTrack(): ReturnType<typeof createTrack> {
    return {
        ...createTrack({
            id: OTHER_TRACK_ID,
            initialAlternativeId: 'alt-2',
            name: 'Prune other track',
            kind: 'midi',
            withoutDefaultDevice: true,
        }),
        devices: [{ id: OTHER_DEVICE_ID, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
    };
}

/** The device ids whose rack the raw yeast slot stores. */
function storedRackDeviceIds(document: Doc<RootDocument>): string[] {
    const slot: unknown = document.yeast ?? null;
    if (typeof slot !== 'object' || slot === null || !('racks' in slot)) {
        return [];
    }
    if (typeof slot.racks !== 'object' || slot.racks === null) {
        return [];
    }
    return Object.keys(slot.racks);
}

function hasGrooveAssignment(): boolean {
    return grooveTemplateStore.value?.assignments.some((assignment) => assignment.consumerId === CONSUMER_ID) ?? false;
}

describe('pruning a removed Yeast device rack once no undo entry can restore it', () => {
    let document: Doc<RootDocument>;
    let disposeReachability: () => void;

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
        trackStore.set({ tracks: [yeastTrack()], selectedTrackId: TRACK_ID, ghostClips: [] });
        registerDeviceStateCopiers();
        setArrangementEventBus({ emit: async () => {} });
        configureInputMonitoringProjectAccess({
            captureRootIdentity: () => 'prune-yeast-rack',
            hasTrack: (trackId) => trackStore.value?.tracks.some((track) => track.id === trackId) ?? false,
            readTrack: (trackId) => trackStore.value?.tracks.find((track) => track.id === trackId) ?? null,
            subscribe: (listener) => trackStore.subscribe(listener),
        });
        yeastStore.hydrate();
        setActiveYeastDevice(DEVICE_ID);
        grooveTemplateStore.set({ templates: defaultGrooveTemplateState.templates, assignments: [] });
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        disposeReachability = initYeastRackReachability();
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: GROOVE_ID, type: 'groove', name: 'Groove' },
        });
        grooveTemplateStore.set({
            templates: defaultGrooveTemplateState.templates,
            assignments: [
                {
                    consumerType: 'yeast-processor',
                    consumerId: CONSUMER_ID,
                    templateId: 'straight',
                    amount: 0.5,
                },
            ],
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        disposeReachability();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('keeps the rack and its groove assignment while undo can restore the device, then prunes both', async () => {
        expect(readYeastRack(DEVICE_ID).processors.map((processor) => processor.type)).toEqual(['groove']);
        expect(hasGrooveAssignment()).toBe(true);

        await executeAppAction({ type: 'removeTrack', payload: { trackId: TRACK_ID } });
        flushAutomergeStorageWrites();

        expect(trackStore.value?.tracks).toEqual([]);
        expect(storedRackDeviceIds(document)).toContain(DEVICE_ID);
        expect(hasGrooveAssignment()).toBe(true);

        await undo();
        flushAutomergeStorageWrites();

        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([TRACK_ID]);
        expect(readYeastRack(DEVICE_ID).processors.map((processor) => processor.type)).toEqual(['groove']);
        expect(hasGrooveAssignment()).toBe(true);

        await redo();
        flushAutomergeStorageWrites();

        expect(trackStore.value?.tracks).toEqual([]);
        expect(storedRackDeviceIds(document)).toContain(DEVICE_ID);
        expect(hasGrooveAssignment()).toBe(true);

        clearUndoHistory();
        await vi.waitFor(() => {
            flushAutomergeStorageWrites();
            expect(storedRackDeviceIds(document)).not.toContain(DEVICE_ID);
        });

        expect(readYeastRack(DEVICE_ID).processors).toEqual([]);
        expect(hasGrooveAssignment()).toBe(false);
    });

    it('prunes the duplicate track rack once undoing the duplicate is discarded', async () => {
        await executeAppAction({ type: 'duplicateTrack', payload: { trackId: TRACK_ID } });
        flushAutomergeStorageWrites();
        const copy = trackStore.value?.tracks.find((track) => track.id !== TRACK_ID);
        const copyDeviceId = copy?.devices.find((device) => device.type === 'yeast')?.id;
        if (!copy || !copyDeviceId) {
            throw new Error('Expected the duplicated track to hold a Yeast device');
        }
        expect(storedRackDeviceIds(document)).toContain(copyDeviceId);

        await undo();
        flushAutomergeStorageWrites();

        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([TRACK_ID]);
        expect(storedRackDeviceIds(document)).toContain(copyDeviceId);

        await executeAppAction({
            type: 'setYeastProcessorBypass',
            payload: { processorId: GROOVE_ID, bypassed: true, expectedBypassed: false, deviceId: DEVICE_ID },
        });
        await vi.waitFor(() => {
            flushAutomergeStorageWrites();
            expect(storedRackDeviceIds(document)).not.toContain(copyDeviceId);
        });

        expect(storedRackDeviceIds(document)).toContain(DEVICE_ID);
        expect(readYeastRack(DEVICE_ID).processors.map((processor) => processor.id)).toEqual([GROOVE_ID]);
    });

    it('keeps the rack and groove assignment through undo of a batch with a later Yeast edit', async () => {
        trackStore.set({
            tracks: [yeastTrack(), otherYeastTrack()],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();

        const batch = await executeAppActionBatch(
            [
                { type: 'removeTrack', payload: { trackId: TRACK_ID } },
                {
                    type: 'addYeastProcessor',
                    payload: {
                        processorId: 'batch-filter',
                        type: 'filter',
                        name: 'Filter',
                        deviceId: OTHER_DEVICE_ID,
                    },
                },
            ],
            { groupId: 'prune-batch-group' }
        );
        flushAutomergeStorageWrites();

        expect(batch.status).toBe('committed');
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([OTHER_TRACK_ID]);
        expect(storedRackDeviceIds(document)).toContain(DEVICE_ID);
        expect(readYeastRack(DEVICE_ID).processors.map((processor) => processor.id)).toEqual([GROOVE_ID]);
        expect(readYeastRack(OTHER_DEVICE_ID).processors.map((processor) => processor.id)).toEqual(['batch-filter']);
        expect(hasGrooveAssignment()).toBe(true);

        await undo();
        flushAutomergeStorageWrites();

        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([TRACK_ID, OTHER_TRACK_ID]);
        expect(storedRackDeviceIds(document)).toContain(DEVICE_ID);
        expect(readYeastRack(DEVICE_ID).processors.map((processor) => processor.id)).toEqual([GROOVE_ID]);
        expect(readYeastRack(OTHER_DEVICE_ID).processors).toEqual([]);
        expect(hasGrooveAssignment()).toBe(true);
    });

    it('keeps the rack through undo and redo of a Bounce In Place-style callback, then prunes it after the callback is discarded', async () => {
        const before = trackStore.value;
        if (!before) {
            throw new Error('Expected a hydrated track store');
        }
        const tracksBefore = before.tracks;
        const tracksAfter = before.tracks.map((track) => (track.id === TRACK_ID ? { ...track, devices: [] } : track));
        // Bounce In Place replaces a track's devices and files this callback from afterCommit;
        // its undo restores the captured tracks, including the track's Yeast device.
        trackStore.set({ ...before, tracks: tracksAfter });
        pushUndoEntry(
            'Bounce Track',
            () => {
                const current = trackStore.value;
                if (current) {
                    trackStore.set({ ...current, tracks: tracksBefore });
                }
            },
            () => {
                const current = trackStore.value;
                if (current) {
                    trackStore.set({ ...current, tracks: tracksAfter });
                }
            }
        );
        await Promise.resolve();
        flushAutomergeStorageWrites();

        expect(storedRackDeviceIds(document)).toContain(DEVICE_ID);
        expect(hasGrooveAssignment()).toBe(true);

        await undo();
        flushAutomergeStorageWrites();

        expect(trackStore.value?.tracks.flatMap((track) => track.devices.map((device) => device.id))).toContain(
            DEVICE_ID
        );
        expect(readYeastRack(DEVICE_ID).processors.map((processor) => processor.id)).toEqual([GROOVE_ID]);
        expect(hasGrooveAssignment()).toBe(true);

        await redo();
        flushAutomergeStorageWrites();

        expect(trackStore.value?.tracks.flatMap((track) => track.devices)).toEqual([]);
        expect(storedRackDeviceIds(document)).toContain(DEVICE_ID);
        expect(hasGrooveAssignment()).toBe(true);

        clearUndoHistory();
        await vi.waitFor(() => {
            flushAutomergeStorageWrites();
            expect(storedRackDeviceIds(document)).not.toContain(DEVICE_ID);
        });

        expect(readYeastRack(DEVICE_ID).processors).toEqual([]);
        expect(hasGrooveAssignment()).toBe(false);
    });
});
