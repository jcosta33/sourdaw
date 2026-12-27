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
import {
    createVersionedCommandEnvelope,
    executeAppAction,
    executeAppActionBatch,
    registerProductionCommandHandlers,
    undo,
} from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { readYeastRack, setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('../../engine/yeastRuntime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../engine/yeastRuntime')>()),
    setYeastRuntimeProjection: vi.fn(),
    applyYeastRuntimeProjection: vi.fn(() => Promise.resolve()),
    getYeastRuntimeStatus: () => 'ready',
    getYeastRuntimeError: () => undefined,
}));

type RootDocument = { yeast?: unknown };
type AddYeastProcessorAction = Extract<AppAction, { type: 'addYeastProcessor' }>;

const TRACK_A = 'track-a';
const TRACK_B = 'track-b';
const DEVICE_A = 'yeast-a';
const DEVICE_B = 'yeast-b';
const PROCESSOR_ID = 'chord-1';
const GROUP_ID = 'yeast-envelope-group';

function midiTrack(id: string, deviceId: string): ReturnType<typeof createTrack> {
    return {
        ...createTrack({ id, initialAlternativeId: `alt-${id}`, name: id, kind: 'midi', withoutDefaultDevice: true }),
        devices: [{ id: deviceId, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
    };
}

function addProcessorAction(overrides: Partial<AddYeastProcessorAction['payload']> = {}): AddYeastProcessorAction {
    return {
        type: 'addYeastProcessor',
        payload: {
            processorId: PROCESSOR_ID,
            type: 'chord',
            name: 'Chord',
            ...overrides,
        },
    };
}

function compileEnvelope(action: AddYeastProcessorAction, groupId?: string) {
    return createVersionedCommandEnvelope({
        action,
        availableDeviceVersions: {},
        expectedEffect: 'Add Yeast processor',
        normalizedProjectRevision: 'rev-1',
        objectReferences: [],
        parameterUnits: [],
        reason: 'Test envelope binding',
        time: [],
        groupId,
    });
}

describe('Yeast addYeastProcessor command envelope device binding', () => {
    let document: Doc<RootDocument>;

    beforeEach(() => {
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
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        yeastStore.hydrate();
        setActiveYeastDevice(null);
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        clearHandlerRegistry();
        undoHistoryStore.set({ past: [], future: [] });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    function addYeastTrack(trackId = TRACK_A, deviceId = DEVICE_A): void {
        const currentTracks = trackStore.value?.tracks ?? [];
        trackStore.set({
            tracks: [...currentTracks, midiTrack(trackId, deviceId)],
            selectedTrackId: trackId,
            ghostClips: [],
        });
        yeastStore.hydrate();
        setActiveYeastDevice(deviceId);
    }

    it('executes a device-less envelope on the single route after a Yeast device is added and records a device-bound undo', async () => {
        const action = addProcessorAction();
        const envelope = compileEnvelope(action);

        addYeastTrack(TRACK_A, DEVICE_A);

        await executeAppAction(action, { commandEnvelope: envelope });
        flushAutomergeStorageWrites();

        expect(readYeastRack(DEVICE_A).processors.map((processor) => processor.id)).toEqual([PROCESSOR_ID]);
        expect(undoHistoryStore.value?.past.at(-1)).toMatchObject({
            kind: 'action',
            inverseAction: {
                type: 'removeYeastProcessor',
                payload: { processorId: PROCESSOR_ID, deviceId: DEVICE_A },
            },
        });

        await undo();
        flushAutomergeStorageWrites();
        expect(readYeastRack(DEVICE_A).processors).toEqual([]);
    });

    it('commits a device-less envelope on the batch route after a Yeast device is added and records a device-bound undo', async () => {
        const action = addProcessorAction();
        const envelope = compileEnvelope(action, GROUP_ID);

        addYeastTrack(TRACK_A, DEVICE_A);

        const result = await executeAppActionBatch([action], {
            commandEnvelopes: [envelope],
            groupId: GROUP_ID,
        });
        flushAutomergeStorageWrites();

        expect(result.status).toBe('committed');
        expect(readYeastRack(DEVICE_A).processors.map((processor) => processor.id)).toEqual([PROCESSOR_ID]);
        expect(undoHistoryStore.value?.past.at(-1)).toMatchObject({
            kind: 'action',
            inverseAction: {
                type: 'removeYeastProcessor',
                payload: { processorId: PROCESSOR_ID, deviceId: DEVICE_A },
            },
        });
    });

    it('still refuses tampered or mismatched envelopes on the single route', async () => {
        const deviceLessAction = addProcessorAction();
        const deviceLessEnvelope = compileEnvelope(deviceLessAction);
        const deviceBoundEnvelope = compileEnvelope(addProcessorAction({ deviceId: DEVICE_A }));

        addYeastTrack(TRACK_A, DEVICE_A);
        addYeastTrack(TRACK_B, DEVICE_B);
        setActiveYeastDevice(DEVICE_A);

        await expect(
            executeAppAction(addProcessorAction({ name: 'Tampered' }), { commandEnvelope: deviceLessEnvelope })
        ).rejects.toThrow('Command envelope does not match action addYeastProcessor');
        await expect(
            executeAppAction(addProcessorAction({ deviceId: DEVICE_A }), { commandEnvelope: deviceLessEnvelope })
        ).rejects.toThrow('Command envelope does not match action addYeastProcessor');
        await expect(
            executeAppAction(addProcessorAction({ deviceId: DEVICE_B }), { commandEnvelope: deviceBoundEnvelope })
        ).rejects.toThrow('Command envelope does not match action addYeastProcessor');
        await expect(executeAppAction(addProcessorAction(), { commandEnvelope: deviceBoundEnvelope })).rejects.toThrow(
            'Command envelope does not match action addYeastProcessor'
        );

        expect(readYeastRack(DEVICE_A).processors).toEqual([]);
        expect(readYeastRack(DEVICE_B).processors).toEqual([]);
    });

    it('still refuses tampered or mismatched envelopes on the batch route', async () => {
        const deviceLessAction = addProcessorAction();
        const deviceLessEnvelope = compileEnvelope(deviceLessAction, GROUP_ID);
        const deviceBoundEnvelope = compileEnvelope(addProcessorAction({ deviceId: DEVICE_A }), GROUP_ID);

        addYeastTrack(TRACK_A, DEVICE_A);
        addYeastTrack(TRACK_B, DEVICE_B);
        setActiveYeastDevice(DEVICE_A);

        for (const [candidate, envelope] of [
            [addProcessorAction({ name: 'Tampered' }), deviceLessEnvelope],
            [addProcessorAction({ deviceId: DEVICE_A }), deviceLessEnvelope],
            [addProcessorAction({ deviceId: DEVICE_B }), deviceBoundEnvelope],
            [addProcessorAction(), deviceBoundEnvelope],
        ] as const) {
            await expect(
                executeAppActionBatch([candidate], {
                    commandEnvelopes: [envelope],
                    groupId: GROUP_ID,
                })
            ).resolves.toEqual({
                status: 'rejected',
                reason: 'Command envelope does not match action addYeastProcessor',
                actions: [],
            });
        }

        expect(readYeastRack(DEVICE_A).processors).toEqual([]);
        expect(readYeastRack(DEVICE_B).processors).toEqual([]);
    });

    it('still binds deviceId to the active device on a fresh dispatch without a command envelope', async () => {
        addYeastTrack(TRACK_A, DEVICE_A);

        let observed: Readonly<AppAction> | null = null;
        await executeAppAction(addProcessorAction(), {
            observeMaterializedAction: (materialized) => {
                observed = materialized;
            },
        });
        flushAutomergeStorageWrites();

        expect(observed).toMatchObject({
            type: 'addYeastProcessor',
            payload: { processorId: PROCESSOR_ID, deviceId: DEVICE_A },
        });
        expect(readYeastRack(DEVICE_A).processors.map((processor) => processor.id)).toEqual([PROCESSOR_ID]);
        expect(undoHistoryStore.value?.past.at(-1)).toMatchObject({
            kind: 'action',
            inverseAction: {
                type: 'removeYeastProcessor',
                payload: { processorId: PROCESSOR_ID, deviceId: DEVICE_A },
            },
            redoAction: {
                type: 'addYeastProcessor',
                payload: { processorId: PROCESSOR_ID, deviceId: DEVICE_A },
            },
        });
    });

    function seedTwoYeastTracksSelectedA(): void {
        trackStore.set({
            tracks: [midiTrack(TRACK_A, DEVICE_A), midiTrack(TRACK_B, DEVICE_B)],
            selectedTrackId: TRACK_A,
            ghostClips: [],
        });
        yeastStore.hydrate();
        setActiveYeastDevice(null);
    }

    function compileAnyEnvelope(action: AppAction, groupId: string) {
        return createVersionedCommandEnvelope({
            action,
            availableDeviceVersions: {},
            expectedEffect: action.type,
            normalizedProjectRevision: 'rev-1',
            objectReferences: [],
            parameterUnits: [],
            reason: 'Test envelope batch order',
            time: [],
            groupId,
        });
    }

    it('conflicts when a device-less addYeastProcessor envelope follows removeTrack in a batch', async () => {
        seedTwoYeastTracksSelectedA();
        const removeA: AppAction = { type: 'removeTrack', payload: { trackId: TRACK_A } };
        const addAction = addProcessorAction();
        const result = await executeAppActionBatch([removeA, addAction], {
            commandEnvelopes: [compileAnyEnvelope(removeA, GROUP_ID), compileAnyEnvelope(addAction, GROUP_ID)],
            groupId: GROUP_ID,
        });
        flushAutomergeStorageWrites();

        expect(result.status).toBe('conflicted');
        expect(readYeastRack(DEVICE_A).processors).toEqual([]);
        expect(readYeastRack(DEVICE_B).processors).toEqual([]);
    });

    it('conflicts when a device-less removeYeastProcessor envelope follows removeTrack in a batch', async () => {
        seedTwoYeastTracksSelectedA();
        await executeAppAction(addProcessorAction({ deviceId: DEVICE_A }));
        await executeAppAction(addProcessorAction({ deviceId: DEVICE_B }));
        flushAutomergeStorageWrites();
        setActiveYeastDevice(null);

        const removeA: AppAction = { type: 'removeTrack', payload: { trackId: TRACK_A } };
        const expectedProcessor = readYeastRack(DEVICE_A).processors[0]!;
        const removeAction: AppAction = {
            type: 'removeYeastProcessor',
            payload: {
                processorId: PROCESSOR_ID,
                expectedProcessor,
                expectedIndex: 0,
            },
        };

        const result = await executeAppActionBatch([removeA, removeAction], {
            commandEnvelopes: [compileAnyEnvelope(removeA, GROUP_ID), compileAnyEnvelope(removeAction, GROUP_ID)],
            groupId: GROUP_ID,
        });
        flushAutomergeStorageWrites();

        expect(result.status).toBe('conflicted');
        expect(readYeastRack(DEVICE_A).processors.map((processor) => processor.id)).toEqual([PROCESSOR_ID]);
        expect(readYeastRack(DEVICE_B).processors.map((processor) => processor.id)).toEqual([PROCESSOR_ID]);
    });

    it('commits a device-less addYeastProcessor envelope when addTrack follows it in a batch', async () => {
        seedTwoYeastTracksSelectedA();
        const addAction = addProcessorAction();
        const addTrackAction: AppAction = {
            type: 'addTrack',
            payload: { id: 'extra-track', kind: 'midi', name: 'Extra', select: false },
        };
        const result = await executeAppActionBatch([addAction, addTrackAction], {
            commandEnvelopes: [compileAnyEnvelope(addAction, GROUP_ID), compileAnyEnvelope(addTrackAction, GROUP_ID)],
            groupId: GROUP_ID,
        });
        flushAutomergeStorageWrites();

        expect(result.status).toBe('committed');
        expect(readYeastRack(DEVICE_A).processors.map((processor) => processor.id)).toEqual([PROCESSOR_ID]);
        expect(readYeastRack(DEVICE_B).processors).toEqual([]);
        expect(undoHistoryStore.value?.past).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    kind: 'action',
                    groupId: GROUP_ID,
                    inverseAction: expect.objectContaining({
                        type: 'removeYeastProcessor',
                        payload: expect.objectContaining({ processorId: PROCESSOR_ID, deviceId: DEVICE_A }),
                    }),
                }),
            ])
        );
    });
});
