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
import { clearHandlerRegistry, getHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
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
import { arrangementStore, projectStore, type ArrangementStoreState } from '#/modules/Project/stores';

import { encodeRack } from '../../stores/yeastRackCodec';
import {
    type YeastProcessorInfo,
    LEGACY_SHARED_RACK_DEVICE_ID,
    readYeastRack,
    setActiveYeastDevice,
    yeastStore,
} from '../../stores/yeastStore';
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
const INACTIVE_ARRANGEMENT_ID = 'prune-inactive-arrangement';
const INACTIVE_TRACK_ID = 'prune-inactive-track';
const INACTIVE_DEVICE_ID = 'prune-inactive-yeast';
const INACTIVE_GROOVE_ID = 'prune-inactive-groove';
const UNREACHABLE_DEVICE_ID = 'prune-unreachable-yeast';
const UNREACHABLE_GROOVE_ID = 'prune-unreachable-groove';
const LEGACY_GROOVE_ID = 'prune-legacy-groove';
const INACTIVE_CONSUMER_ID = getScopedGrooveConsumerId({
    ownerId: YEAST_GROOVE_OWNER_ID,
    localId: INACTIVE_GROOVE_ID,
});
const UNREACHABLE_CONSUMER_ID = getScopedGrooveConsumerId({
    ownerId: YEAST_GROOVE_OWNER_ID,
    localId: UNREACHABLE_GROOVE_ID,
});

function grooveProcessor(id: string, name: string): YeastProcessorInfo {
    return { id, type: 'groove', name, bypassed: false };
}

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

function inactiveYeastTrack(): ReturnType<typeof createTrack> {
    return {
        ...createTrack({
            id: INACTIVE_TRACK_ID,
            initialAlternativeId: 'alt-inactive',
            name: 'Prune inactive track',
            kind: 'midi',
            withoutDefaultDevice: true,
        }),
        devices: [{ id: INACTIVE_DEVICE_ID, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
    };
}

function inactiveArrangement(): ArrangementStoreState['arrangements'][number] {
    return {
        id: INACTIVE_ARRANGEMENT_ID,
        name: 'Inactive arrangement',
        tracks: { tracks: [inactiveYeastTrack()], selectedTrackId: null },
        automation: { lanes: [] },
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
    };
}

function addStoredRack(
    document: Doc<RootDocument>,
    deviceId: string,
    processors: readonly YeastProcessorInfo[]
): Doc<RootDocument> {
    return change(document, (draft) => {
        const slot = draft.yeast as { racks: Record<string, unknown> };
        slot.racks[deviceId] = encodeRack(processors);
    });
}

function withStoredYeastSlot(document: Doc<RootDocument>, slot: unknown): Doc<RootDocument> {
    return change(document, (draft) => {
        draft.yeast = structuredClone(slot);
    });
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

function hasGrooveAssignment(consumerId: string = CONSUMER_ID): boolean {
    return grooveTemplateStore.value?.assignments.some((assignment) => assignment.consumerId === consumerId) ?? false;
}

function undoActionTypes(): string[] {
    const history = undoHistoryStore.value;
    if (!history) {
        return [];
    }
    return [...history.past, ...history.future].flatMap((entry) =>
        entry.kind === 'action' ? [entry.action.type] : []
    );
}

function spyOnMaintenanceHandler() {
    const handler = getHandlerMap().pruneUnreachableYeastRacks;
    if (!handler?.isNoop) {
        throw new Error('Expected a registered pruneUnreachableYeastRacks handler with isNoop');
    }
    return {
        isNoop: vi.spyOn(handler, 'isNoop'),
        execute: vi.spyOn(handler, 'execute'),
    };
}

describe('pruning a removed Yeast device rack once no undo entry can restore it', () => {
    let document: Doc<RootDocument>;
    let documentWriteCount: number;
    let disposeReachability: () => void;
    let maintenance: ReturnType<typeof spyOnMaintenanceHandler>;
    let arrangementStateBeforeTest: ArrangementStoreState | null;

    beforeEach(async () => {
        arrangementStateBeforeTest = arrangementStore.value;
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        undoHistoryStore.set({ past: [], future: [] });
        document = from({});
        documentWriteCount = 0;
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                documentWriteCount += 1;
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
        maintenance = spyOnMaintenanceHandler();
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
        await vi.waitFor(() => expect(maintenance.isNoop).toHaveBeenCalled());
        maintenance.isNoop.mockClear();
        maintenance.execute.mockClear();
    });

    afterEach(() => {
        disposeReachability();
        if (arrangementStateBeforeTest) {
            arrangementStore.set(arrangementStateBeforeTest);
            arrangementStateBeforeTest = null;
        }
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        vi.restoreAllMocks();
    });

    async function expectLegacyRackSurvives(legacySlot: unknown, assertStoredSlot: () => void): Promise<void> {
        document = withStoredYeastSlot(document, legacySlot);
        yeastStore.hydrate();
        flushAutomergeStorageWrites();
        expect(readYeastRack(DEVICE_ID).processors.map((processor) => processor.id)).toEqual([LEGACY_GROOVE_ID]);

        const project = projectStore.value;
        if (!project) {
            throw new Error('Expected project store state');
        }
        projectStore.set({ ...project, dirty: false });
        flushAutomergeStorageWrites();
        maintenance.isNoop.mockClear();
        maintenance.execute.mockClear();
        documentWriteCount = 0;
        const documentBefore = document;

        clearUndoHistory();
        await vi.waitFor(() => expect(maintenance.isNoop).toHaveBeenCalled());
        flushAutomergeStorageWrites();

        expect(maintenance.execute).not.toHaveBeenCalled();
        expect(document).toBe(documentBefore);
        expect(documentWriteCount).toBe(0);
        expect(projectStore.value?.dirty).toBe(false);
        expect(readYeastRack(DEVICE_ID).processors.map((processor) => processor.id)).toEqual([LEGACY_GROOVE_ID]);
        assertStoredSlot();
    }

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

        maintenance.isNoop.mockClear();
        maintenance.execute.mockClear();
        clearUndoHistory();
        await vi.waitFor(() => expect(maintenance.execute).toHaveBeenCalled());
        await vi.waitFor(() => {
            flushAutomergeStorageWrites();
            expect(storedRackDeviceIds(document)).not.toContain(DEVICE_ID);
        });

        expect(maintenance.isNoop).toHaveBeenCalled();
        expect(undoActionTypes()).toEqual([]);
        expect(readYeastRack(DEVICE_ID).processors).toEqual([]);
        expect(hasGrooveAssignment()).toBe(false);
    });

    it('writes nothing when every stored rack is reachable', async () => {
        maintenance.isNoop.mockClear();
        maintenance.execute.mockClear();
        documentWriteCount = 0;
        const documentBefore = document;
        const rackBefore = readYeastRack(DEVICE_ID);

        clearUndoHistory();
        await vi.waitFor(() => expect(maintenance.isNoop).toHaveBeenCalled());
        flushAutomergeStorageWrites();

        expect(maintenance.execute).not.toHaveBeenCalled();
        expect(document).toBe(documentBefore);
        expect(documentWriteCount).toBe(0);
        expect(storedRackDeviceIds(document)).toEqual([DEVICE_ID]);
        expect(readYeastRack(DEVICE_ID)).toEqual(rackBefore);
        expect(hasGrooveAssignment()).toBe(true);
    });

    it('keeps a legacy v1 single-rack slot without a document or dirty write', async () => {
        const legacyRack = encodeRack([grooveProcessor(LEGACY_GROOVE_ID, 'Legacy groove')]);
        await expectLegacyRackSurvives(legacyRack, () => {
            expect((document.yeast as { schemaVersion?: unknown }).schemaVersion).toBe(1);
        });
    });

    it('keeps a v2 slot whose only rack is parked under the legacy device id', async () => {
        const parkedRack = encodeRack([grooveProcessor(LEGACY_GROOVE_ID, 'Legacy groove')]);
        await expectLegacyRackSurvives(
            { schemaVersion: 2, racks: { [LEGACY_SHARED_RACK_DEVICE_ID]: parkedRack } },
            () => {
                const slot = document.yeast as { schemaVersion: number; racks: Record<string, unknown> };
                expect(slot.schemaVersion).toBe(2);
                expect(Object.keys(slot.racks)).toEqual([LEGACY_SHARED_RACK_DEVICE_ID]);
            }
        );
    });

    it('keeps a parked legacy rack when no live device can adopt it', async () => {
        const parkedRack = encodeRack([grooveProcessor(LEGACY_GROOVE_ID, 'Legacy groove')]);
        document = withStoredYeastSlot(document, {
            schemaVersion: 2,
            racks: { [LEGACY_SHARED_RACK_DEVICE_ID]: parkedRack },
        });
        yeastStore.hydrate();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });

        const project = projectStore.value;
        if (!project) {
            throw new Error('Expected project store state');
        }
        projectStore.set({ ...project, dirty: false });
        flushAutomergeStorageWrites();
        maintenance.isNoop.mockClear();
        maintenance.execute.mockClear();
        documentWriteCount = 0;
        const documentBefore = document;

        clearUndoHistory();
        await vi.waitFor(() => expect(maintenance.isNoop).toHaveBeenCalled());
        flushAutomergeStorageWrites();

        expect(maintenance.execute).not.toHaveBeenCalled();
        expect(document).toBe(documentBefore);
        expect(documentWriteCount).toBe(0);
        expect(projectStore.value?.dirty).toBe(false);
        const slot = document.yeast as {
            schemaVersion: number;
            racks: Record<string, { processors: Record<string, unknown> }>;
        };
        expect(slot.schemaVersion).toBe(2);
        expect(Object.keys(slot.racks)).toEqual([LEGACY_SHARED_RACK_DEVICE_ID]);
        const storedParkedRack = slot.racks[LEGACY_SHARED_RACK_DEVICE_ID];
        if (!storedParkedRack) {
            throw new Error('Expected the parked legacy rack');
        }
        expect(Object.keys(storedParkedRack.processors)).toEqual([LEGACY_GROOVE_ID]);
    });

    it('keeps the rack and groove assignment of an inactive stored arrangement', async () => {
        const arrangements = arrangementStore.value;
        if (!arrangements) {
            throw new Error('Expected arrangement store state');
        }
        arrangementStore.set({
            ...arrangements,
            arrangements: [...arrangements.arrangements, inactiveArrangement()],
        });
        flushAutomergeStorageWrites();

        document = addStoredRack(document, INACTIVE_DEVICE_ID, [
            grooveProcessor(INACTIVE_GROOVE_ID, 'Inactive groove'),
        ]);
        document = addStoredRack(document, UNREACHABLE_DEVICE_ID, [
            grooveProcessor(UNREACHABLE_GROOVE_ID, 'Unreachable groove'),
        ]);
        yeastStore.hydrate();
        const otherAssignments =
            grooveTemplateStore.value?.assignments.filter(
                (assignment) =>
                    assignment.consumerId !== INACTIVE_CONSUMER_ID && assignment.consumerId !== UNREACHABLE_CONSUMER_ID
            ) ?? [];
        grooveTemplateStore.set({
            templates: defaultGrooveTemplateState.templates,
            assignments: [
                ...otherAssignments,
                {
                    consumerType: 'yeast-processor',
                    consumerId: INACTIVE_CONSUMER_ID,
                    templateId: 'straight',
                    amount: 0.5,
                },
                {
                    consumerType: 'yeast-processor',
                    consumerId: UNREACHABLE_CONSUMER_ID,
                    templateId: 'straight',
                    amount: 0.5,
                },
            ],
        });
        flushAutomergeStorageWrites();

        maintenance.isNoop.mockClear();
        maintenance.execute.mockClear();
        clearUndoHistory();
        await vi.waitFor(() => expect(maintenance.execute).toHaveBeenCalled());
        await vi.waitFor(() => {
            flushAutomergeStorageWrites();
            expect(storedRackDeviceIds(document)).not.toContain(UNREACHABLE_DEVICE_ID);
        });

        expect(storedRackDeviceIds(document)).toContain(INACTIVE_DEVICE_ID);
        expect(storedRackDeviceIds(document)).toContain(DEVICE_ID);
        expect(readYeastRack(INACTIVE_DEVICE_ID).processors.map((processor) => processor.id)).toEqual([
            INACTIVE_GROOVE_ID,
        ]);
        expect(hasGrooveAssignment(INACTIVE_CONSUMER_ID)).toBe(true);
        expect(hasGrooveAssignment(UNREACHABLE_CONSUMER_ID)).toBe(false);
        expect(hasGrooveAssignment()).toBe(true);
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
        await vi.waitFor(() => expect(maintenance.execute).toHaveBeenCalled());
        await vi.waitFor(() => {
            flushAutomergeStorageWrites();
            expect(storedRackDeviceIds(document)).not.toContain(copyDeviceId);
        });

        expect(storedRackDeviceIds(document)).toContain(DEVICE_ID);
        expect(readYeastRack(DEVICE_ID).processors.map((processor) => processor.id)).toEqual([GROOVE_ID]);
        expect(undoActionTypes()).not.toContain('pruneUnreachableYeastRacks');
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

        maintenance.isNoop.mockClear();
        maintenance.execute.mockClear();
        clearUndoHistory();
        await vi.waitFor(() => expect(maintenance.execute).toHaveBeenCalled());
        await vi.waitFor(() => {
            flushAutomergeStorageWrites();
            expect(storedRackDeviceIds(document)).not.toContain(DEVICE_ID);
        });

        expect(maintenance.isNoop).toHaveBeenCalled();
        expect(undoActionTypes()).toEqual([]);
        expect(readYeastRack(DEVICE_ID).processors).toEqual([]);
        expect(hasGrooveAssignment()).toBe(false);
    });
});
