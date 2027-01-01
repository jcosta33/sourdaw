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
    clearUndoHistory,
    redo,
    registerProductionCommandHandlers,
    undo,
} from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { decodeArpPatternParams } from '../../models/ArpPattern';
import { readYeastRack, setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';
import { readYeastDeviceGrounding } from '../../useCases/readYeastDeviceGrounding';
import { readYeastDeviceScalarControls } from '../../useCases/readYeastDeviceScalarControls';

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
const FOLDER_ID = 'rack-folder';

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

    it('round-trips guarded atomic scalar edits from absent and explicit defaults', async () => {
        seedTwoYeastTracksSelectedA();
        setActiveYeastDevice(DEVICE_A);
        for (const deviceId of [DEVICE_A, DEVICE_B]) {
            await executeAppAction(addProcessorAction({ deviceId }));
        }
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const beforeA = structuredClone(readYeastRack(DEVICE_A));
        const beforeB = structuredClone(readYeastRack(DEVICE_B));
        const control = readYeastDeviceScalarControls(DEVICE_B)?.processors[0]?.parameters.find(
            (entry) => entry.id === 'strum_ms'
        );
        expect(control).toMatchObject({ value: 0, valuePresent: false });
        const absent = await executeAppActionBatch(
            [
                {
                    type: 'setYeastProcessorParam',
                    payload: {
                        deviceId: DEVICE_B,
                        processorId: PROCESSOR_ID,
                        paramId: 'strum_ms',
                        value: 42,
                        expectedValuePresent: false,
                    },
                },
            ],
            { source: 'prompt', requireCompensation: true, groupId: 'scalar-absent', groupLabel: 'Scalar absent' }
        );
        expect(absent.status).toBe('committed');
        const absentChanged = structuredClone(readYeastRack(DEVICE_B));
        await undo();
        expect(readYeastRack(DEVICE_A)).toEqual(beforeA);
        expect(readYeastRack(DEVICE_B)).toEqual(beforeB);
        expect(
            readYeastDeviceScalarControls(DEVICE_B)?.processors[0]?.parameters.find((entry) => entry.id === 'strum_ms')
        ).toMatchObject({ value: 0, valuePresent: false });
        await redo();
        expect(readYeastRack(DEVICE_B)).toEqual(absentChanged);
        await undo();
        clearUndoHistory();
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_B, processorId: PROCESSOR_ID, paramId: 'strum_ms', value: 0 },
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const explicit = structuredClone(readYeastRack(DEVICE_B));
        expect(
            readYeastDeviceScalarControls(DEVICE_B)?.processors[0]?.parameters.find((entry) => entry.id === 'strum_ms')
        ).toMatchObject({ value: 0, valuePresent: true });
        const result = await executeAppActionBatch(
            [
                {
                    type: 'setYeastProcessorParam',
                    payload: {
                        deviceId: DEVICE_B,
                        processorId: PROCESSOR_ID,
                        paramId: 'strum_ms',
                        value: 42,
                        expectedValue: 0,
                        expectedValuePresent: true,
                    },
                },
            ],
            { source: 'prompt', requireCompensation: true, groupId: 'scalar-explicit', groupLabel: 'Scalar explicit' }
        );
        expect(result.status).toBe('committed');
        const changed = structuredClone(readYeastRack(DEVICE_B));
        await undo();
        expect(readYeastRack(DEVICE_B)).toEqual(explicit);
        await redo();
        expect(readYeastRack(DEVICE_B)).toEqual(changed);
        expect(readYeastRack(DEVICE_A)).toEqual(beforeA);
    });

    it('round-trips a guarded same-field atomic sequence from absence', async () => {
        seedTwoYeastTracksSelectedA();
        setActiveYeastDevice(DEVICE_A);
        for (const deviceId of [DEVICE_A, DEVICE_B]) {
            await executeAppAction(addProcessorAction({ deviceId }));
        }
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const beforeA = structuredClone(readYeastRack(DEVICE_A));
        const beforeB = structuredClone(readYeastRack(DEVICE_B));
        const result = await executeAppActionBatch(
            [
                {
                    type: 'setYeastProcessorParam',
                    payload: {
                        deviceId: DEVICE_B,
                        processorId: PROCESSOR_ID,
                        paramId: 'strum_ms',
                        value: 15,
                        expectedValuePresent: false,
                    },
                },
                {
                    type: 'setYeastProcessorParam',
                    payload: {
                        deviceId: DEVICE_B,
                        processorId: PROCESSOR_ID,
                        paramId: 'strum_ms',
                        value: 42,
                        expectedValuePresent: true,
                        expectedValue: 15,
                    },
                },
            ],
            { source: 'prompt', requireCompensation: true, groupId: 'scalar-sequence', groupLabel: 'Scalar sequence' }
        );
        expect(result.status).toBe('committed');
        const changed = structuredClone(readYeastRack(DEVICE_B));
        await undo();
        expect(readYeastRack(DEVICE_A)).toEqual(beforeA);
        expect(readYeastRack(DEVICE_B)).toEqual(beforeB);
        await redo();
        expect(readYeastRack(DEVICE_B)).toEqual(changed);
    });

    it('refuses invalid or stale guarded scalar values while preserving legacy out-of-range replay', async () => {
        seedTwoYeastTracksSelectedA();
        setActiveYeastDevice(DEVICE_A);
        for (const deviceId of [DEVICE_A, DEVICE_B]) {
            await executeAppAction(addProcessorAction({ deviceId }));
        }
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const beforeA = structuredClone(readYeastRack(DEVICE_A));
        const beforeB = structuredClone(readYeastRack(DEVICE_B));
        for (const [paramId, value] of [
            ['strum_ms', -1],
            ['strum_ms', 101],
            ['strum_ms', Number.NaN],
            ['strum_ms', Infinity],
            ['voicing', 1.5],
            ['voicing', 4],
            ['pattern_len', 1],
            ['amount', 0.5],
            ['learn', 1],
            ['not-a-control', 1],
        ] as const) {
            const result = await executeAppActionBatch(
                [
                    {
                        type: 'setYeastProcessorParam',
                        payload: {
                            deviceId: DEVICE_B,
                            processorId: PROCESSOR_ID,
                            paramId,
                            value,
                            expectedValuePresent: false,
                        },
                    },
                ],
                { source: 'prompt', requireCompensation: true, groupId: 'invalid-scalar', groupLabel: 'Invalid scalar' }
            );
            expect(result.status).not.toBe('committed');
            expect(readYeastRack(DEVICE_A)).toEqual(beforeA);
            expect(readYeastRack(DEVICE_B)).toEqual(beforeB);
            expect(undoHistoryStore.value?.past).toEqual([]);
        }
        for (const forged of [
            { deleteParameter: true },
            { expectedValuePresent: true },
            { expectedValuePresent: false, expectedValue: 0 },
            { expectedValuePresent: false, deleteParameter: true },
        ] as const) {
            const result = await executeAppActionBatch(
                [
                    {
                        type: 'setYeastProcessorParam',
                        payload: {
                            deviceId: DEVICE_B,
                            processorId: PROCESSOR_ID,
                            paramId: 'strum_ms',
                            value: 42,
                            ...forged,
                        },
                    },
                ],
                { source: 'prompt', requireCompensation: true, groupId: 'invalid-guard', groupLabel: 'Invalid guard' }
            );
            expect(result.status).not.toBe('committed');
            expect(readYeastRack(DEVICE_B)).toEqual(beforeB);
            expect(undoHistoryStore.value?.past).toEqual([]);
        }
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_B, processorId: PROCESSOR_ID, paramId: 'strum_ms', value: 500 },
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const old = structuredClone(readYeastRack(DEVICE_B));
        const guarded = await executeAppActionBatch(
            [
                {
                    type: 'setYeastProcessorParam',
                    payload: {
                        deviceId: DEVICE_B,
                        processorId: PROCESSOR_ID,
                        paramId: 'strum_ms',
                        value: 42,
                        expectedValuePresent: true,
                        expectedValue: 500,
                    },
                },
            ],
            { source: 'prompt', requireCompensation: true, groupId: 'old-scalar', groupLabel: 'Old scalar' }
        );
        expect(guarded.status).not.toBe('committed');
        expect(readYeastRack(DEVICE_B)).toEqual(old);
        expect(undoHistoryStore.value?.past).toEqual([]);
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: {
                deviceId: DEVICE_B,
                processorId: PROCESSOR_ID,
                paramId: 'strum_ms',
                value: 42,
                expectedValue: 500,
            },
        });
        await undo();
        expect(readYeastRack(DEVICE_B)).toEqual(old);
        expect(readYeastRack(DEVICE_A)).toEqual(beforeA);
    });

    it('preserves a legacy fractional stored value while refusing a new guarded edit without a safe inverse', async () => {
        seedTwoYeastTracksSelectedA();
        setActiveYeastDevice(DEVICE_A);
        await executeAppAction(addProcessorAction({ deviceId: DEVICE_B, type: 'transposer', name: 'Transposer' }));
        const semitones = readYeastDeviceScalarControls(DEVICE_B)?.processors[0]?.parameters.find(
            (parameter) => parameter.id === 'semitones'
        );
        expect(semitones).toMatchObject({ kind: 'knob', min: -12, max: 12, step: 1, unit: 'st' });
        expect(semitones).not.toHaveProperty('numericDomain');
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_B, processorId: PROCESSOR_ID, paramId: 'semitones', value: 1.25 },
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const old = structuredClone(readYeastRack(DEVICE_B));
        const guarded = await executeAppActionBatch(
            [
                {
                    type: 'setYeastProcessorParam',
                    payload: {
                        deviceId: DEVICE_B,
                        processorId: PROCESSOR_ID,
                        paramId: 'semitones',
                        value: 2,
                        expectedValuePresent: true,
                        expectedValue: 1.25,
                    },
                },
            ],
            {
                source: 'prompt',
                requireCompensation: true,
                groupId: 'fractional-old',
                groupLabel: 'Legacy fractional scalar',
            }
        );
        expect(guarded.status).not.toBe('committed');
        expect(readYeastRack(DEVICE_B)).toEqual(old);
        expect(undoHistoryStore.value?.past).toEqual([]);
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: {
                deviceId: DEVICE_B,
                processorId: PROCESSOR_ID,
                paramId: 'semitones',
                value: 2,
                expectedValue: 1.25,
            },
        });
        await undo();
        expect(readYeastRack(DEVICE_B)).toEqual(old);
    });

    it('preserves exact Humanizer scalar absence through guarded preset-first Undo and Redo', async () => {
        seedTwoYeastTracksSelectedA();
        setActiveYeastDevice(DEVICE_A);
        for (const deviceId of [DEVICE_A, DEVICE_B]) {
            await executeAppAction(addProcessorAction({ deviceId, type: 'humanizer', name: 'Humanizer' }));
        }
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_B, processorId: PROCESSOR_ID, paramId: 'preset', value: 1 },
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const beforeA = structuredClone(readYeastRack(DEVICE_A));
        const beforeB = structuredClone(readYeastRack(DEVICE_B));
        const result = await executeAppActionBatch(
            [
                {
                    type: 'setYeastProcessorParam',
                    payload: {
                        deviceId: DEVICE_B,
                        processorId: PROCESSOR_ID,
                        paramId: 'timing_sigma_ms',
                        value: 7,
                        expectedValuePresent: false,
                    },
                },
            ],
            { source: 'prompt', requireCompensation: true, groupId: 'humanizer-safe', groupLabel: 'Humanizer' }
        );
        expect(result.status).toBe('committed');
        const afterB = structuredClone(readYeastRack(DEVICE_B));
        expect(readYeastRack(DEVICE_A)).toEqual(beforeA);
        await undo();
        expect(readYeastRack(DEVICE_B)).toEqual(beforeB);
        await redo();
        expect(readYeastRack(DEVICE_B)).toEqual(afterB);
        expect(readYeastRack(DEVICE_A)).toEqual(beforeA);
    });

    it('preserves an explicit Humanizer scalar through guarded preset-first Undo and Redo', async () => {
        seedTwoYeastTracksSelectedA();
        setActiveYeastDevice(DEVICE_A);
        await executeAppAction(addProcessorAction({ deviceId: DEVICE_B, type: 'humanizer', name: 'Humanizer' }));
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_B, processorId: PROCESSOR_ID, paramId: 'preset', value: 1 },
        });
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_B, processorId: PROCESSOR_ID, paramId: 'timing_sigma_ms', value: 5 },
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const before = structuredClone(readYeastRack(DEVICE_B));
        const result = await executeAppActionBatch(
            [
                {
                    type: 'setYeastProcessorParam',
                    payload: {
                        deviceId: DEVICE_B,
                        processorId: PROCESSOR_ID,
                        paramId: 'timing_sigma_ms',
                        value: 7,
                        expectedValuePresent: true,
                        expectedValue: 5,
                    },
                },
            ],
            { source: 'prompt', requireCompensation: true, groupId: 'humanizer-present', groupLabel: 'Humanizer' }
        );
        expect(result.status).toBe('committed');
        const after = structuredClone(readYeastRack(DEVICE_B));
        await undo();
        expect(readYeastRack(DEVICE_B)).toEqual(before);
        await redo();
        expect(readYeastRack(DEVICE_B)).toEqual(after);
    });

    it('refuses a guarded Humanizer edit shadowed by a saved or preceding preset', async () => {
        seedTwoYeastTracksSelectedA();
        setActiveYeastDevice(DEVICE_A);
        await executeAppAction(addProcessorAction({ deviceId: DEVICE_B, type: 'humanizer', name: 'Humanizer' }));
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_B, processorId: PROCESSOR_ID, paramId: 'timing_sigma_ms', value: 5 },
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const before = structuredClone(readYeastRack(DEVICE_B));
        const result = await executeAppActionBatch(
            [
                {
                    type: 'setYeastProcessorParam',
                    payload: {
                        deviceId: DEVICE_B,
                        processorId: PROCESSOR_ID,
                        paramId: 'preset',
                        value: 1,
                        expectedValuePresent: false,
                    },
                },
                {
                    type: 'setYeastProcessorParam',
                    payload: {
                        deviceId: DEVICE_B,
                        processorId: PROCESSOR_ID,
                        paramId: 'timing_sigma_ms',
                        value: 7,
                        expectedValuePresent: true,
                        expectedValue: 5,
                    },
                },
            ],
            { source: 'prompt', requireCompensation: true, groupId: 'humanizer-shadow', groupLabel: 'Humanizer' }
        );
        expect(result.status).not.toBe('committed');
        expect(readYeastRack(DEVICE_B)).toEqual(before);
        expect(undoHistoryStore.value?.past).toEqual([]);
    });

    it('refuses stale presence and value even when the requested scalar equals the live value', async () => {
        seedTwoYeastTracksSelectedA();
        setActiveYeastDevice(DEVICE_A);
        for (const deviceId of [DEVICE_A, DEVICE_B]) {
            await executeAppAction(addProcessorAction({ deviceId }));
        }
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_B, processorId: PROCESSOR_ID, paramId: 'strum_ms', value: 0 },
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const beforeA = structuredClone(readYeastRack(DEVICE_A));
        const beforeB = structuredClone(readYeastRack(DEVICE_B));
        for (const guard of [
            { expectedValuePresent: false },
            { expectedValuePresent: true, expectedValue: 1 },
        ] as const) {
            const result = await executeAppActionBatch(
                [
                    {
                        type: 'setYeastProcessorParam',
                        payload: {
                            deviceId: DEVICE_B,
                            processorId: PROCESSOR_ID,
                            paramId: 'strum_ms',
                            value: 0,
                            ...guard,
                        },
                    },
                ],
                { source: 'prompt', requireCompensation: true, groupId: 'stale-scalar', groupLabel: 'Stale scalar' }
            );
            expect(result.status).not.toBe('committed');
            expect(readYeastRack(DEVICE_A)).toEqual(beforeA);
            expect(readYeastRack(DEVICE_B)).toEqual(beforeB);
            expect(undoHistoryStore.value?.past).toEqual([]);
        }
    });

    it('refuses guarded Groove, Learn/Clear and arp codec keys without a write', async () => {
        seedTwoYeastTracksSelectedA();
        setActiveYeastDevice(DEVICE_A);
        for (const [processorId, type] of [
            ['groove', 'groove'],
            ['memory', 'chordMemory'],
            ['arp', 'arpeggiator'],
        ] as const) {
            await executeAppAction({
                type: 'addYeastProcessor',
                payload: { deviceId: DEVICE_B, processorId, type, name: processorId },
            });
        }
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const before = structuredClone(readYeastRack(DEVICE_B));
        for (const [processorId, paramId, value] of [
            ['groove', 'amount', 0.5],
            ['memory', 'learn', 1],
            ['memory', 'clear', 1],
            ['arp', 'pattern_len', 8],
        ] as const) {
            const result = await executeAppActionBatch(
                [
                    {
                        type: 'setYeastProcessorParam',
                        payload: { deviceId: DEVICE_B, processorId, paramId, value, expectedValuePresent: false },
                    },
                ],
                { source: 'prompt', requireCompensation: true, groupId: 'special-scalar', groupLabel: 'Special scalar' }
            );
            expect(result.status).not.toBe('committed');
            expect(readYeastRack(DEVICE_B)).toEqual(before);
            expect(undoHistoryStore.value?.past).toEqual([]);
        }
    });

    it('captures exact saved owner preimages on the named nonselected rack', async () => {
        seedTwoYeastTracksSelectedA();
        setActiveYeastDevice(DEVICE_A);
        for (const deviceId of [DEVICE_A, DEVICE_B]) {
            await executeAppAction({
                type: 'addYeastProcessor',
                payload: { deviceId, processorId: 'same-arp', type: 'arpeggiator', name: deviceId },
            });
        }
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_B, processorId: 'same-arp', paramId: 'gate', value: 0.42 },
        });
        flushAutomergeStorageWrites();
        const saved = structuredClone(readYeastRack(DEVICE_B).processors[0]);
        const other = readYeastDeviceGrounding(DEVICE_B);
        expect(other?.processors).toEqual([{ snapshot: saved, arpSteps: decodeArpPatternParams(saved?.params) }]);
        expect(other?.processors[0]?.snapshot.params?.gate).toBe(0.42);
        expect(readYeastDeviceGrounding(DEVICE_A)?.processors[0]?.snapshot.name).toBe(DEVICE_A);
        expect(readYeastDeviceGrounding('missing')).toBeNull();
        expect(trackStore.value?.selectedTrackId).toBe(TRACK_A);
        trackStore.set({ tracks: [midiTrack(TRACK_A, DEVICE_A)], selectedTrackId: TRACK_A, ghostClips: [] });
        expect(readYeastDeviceGrounding(DEVICE_B)).toBeNull();
    });

    it('reads fresh saved scalar controls for the addressed rack even with duplicate processor ids', async () => {
        seedTwoYeastTracksSelectedA();
        setActiveYeastDevice(DEVICE_A);
        await executeAppAction(addProcessorAction({ deviceId: DEVICE_A }));
        await executeAppAction(addProcessorAction({ deviceId: DEVICE_B }));
        await executeAppAction(
            addProcessorAction({ deviceId: DEVICE_B, processorId: 'filter-2', type: 'filter', name: 'Filter' })
        );
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_A, processorId: PROCESSOR_ID, paramId: 'strum_ms', value: 17 },
        });
        flushAutomergeStorageWrites();

        const emptyTrack = midiTrack('track-empty', 'yeast-empty');
        const nonYeastTrack = {
            ...createTrack({
                id: 'track-other',
                initialAlternativeId: 'alt-other',
                name: 'Other',
                kind: 'midi',
                withoutDefaultDevice: true,
            }),
            devices: [{ id: 'other-device', name: 'EQ', type: 'eq', bypassed: false, parameterValues: {} }],
        };
        const existingTracks = trackStore.value?.tracks ?? [];
        trackStore.set({
            tracks: [...existingTracks, emptyTrack, nonYeastTrack],
            selectedTrackId: TRACK_A,
            ghostClips: [],
        });

        const activeBefore = readYeastDeviceScalarControls(DEVICE_A);
        const otherBefore = readYeastDeviceScalarControls(DEVICE_B);
        expect(activeBefore?.processors.map(({ id }) => id)).toEqual([PROCESSOR_ID]);
        expect(otherBefore?.processors.map(({ id }) => id)).toEqual([PROCESSOR_ID, 'filter-2']);
        expect(otherBefore?.processors[0]).toMatchObject({
            id: PROCESSOR_ID,
            type: 'chord',
            name: 'Chord',
            bypassed: false,
        });
        expect(otherBefore?.processors[0]?.parameters.map(({ id }) => id)).toEqual([
            'chord_type',
            'voicing',
            'strum_ms',
            'strum_direction',
        ]);
        expect(activeBefore?.processors[0]?.parameters[2]).toMatchObject({
            id: 'strum_ms',
            label: 'Strum',
            kind: 'knob',
            min: 0,
            max: 100,
            step: 1,
            unit: 'ms',
            value: 17,
            valuePresent: true,
        });
        expect(otherBefore?.processors[0]?.parameters[2]).toMatchObject({ value: 0, valuePresent: false });
        expect(otherBefore?.processors[0]?.parameters[0]).toMatchObject({
            id: 'chord_type',
            kind: 'choice',
            options: [
                { value: 0, label: 'Major' },
                { value: 1, label: 'Minor' },
                { value: 2, label: 'Dim' },
                { value: 3, label: 'Aug' },
                { value: 4, label: 'Sus2' },
                { value: 5, label: 'Sus4' },
                { value: 6, label: 'Dom7' },
                { value: 7, label: 'Maj7' },
                { value: 8, label: 'Min7' },
                { value: 9, label: 'Dim7' },
                { value: 10, label: '9th' },
                { value: 11, label: '11th' },
            ],
            value: 0,
            valuePresent: false,
        });
        expect(readYeastDeviceScalarControls('yeast-empty')).toEqual({
            deviceId: 'yeast-empty',
            processors: [],
            processorTypes: expect.any(Array),
        });
        expect(readYeastDeviceScalarControls('other-device')).toBeNull();
        expect(readYeastDeviceScalarControls('missing')).toBeNull();
        expect(readYeastDeviceScalarControls('')).toBeNull();

        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: DEVICE_B, processorId: PROCESSOR_ID, paramId: 'strum_ms', value: 42 },
        });
        flushAutomergeStorageWrites();

        expect(readYeastDeviceScalarControls(DEVICE_B)?.processors[0]?.parameters[2]).toMatchObject({
            value: 42,
            valuePresent: true,
        });
        expect(readYeastDeviceScalarControls(DEVICE_A)).toEqual(activeBefore);
        expect(trackStore.value?.selectedTrackId).toBe(TRACK_A);
        trackStore.set({ tracks: [midiTrack(TRACK_A, DEVICE_A)], selectedTrackId: TRACK_A, ghostClips: [] });
        expect(readYeastDeviceScalarControls(DEVICE_B)).toBeNull();
    });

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

    it('conflicts before a guarded group restore can retarget a device-less envelope', async () => {
        const folder = createTrack({
            id: FOLDER_ID,
            initialAlternativeId: `alt-${FOLDER_ID}`,
            name: FOLDER_ID,
            kind: 'folder',
            withoutDefaultDevice: true,
        });
        const trackB = { ...midiTrack(TRACK_B, DEVICE_B), parentId: FOLDER_ID };
        trackStore.set({
            tracks: [midiTrack(TRACK_A, DEVICE_A), folder, trackB],
            selectedTrackId: FOLDER_ID,
            ghostClips: [],
        });
        yeastStore.hydrate();
        setActiveYeastDevice(null);

        await executeAppAction(addProcessorAction({ deviceId: DEVICE_A }));
        await executeAppAction(addProcessorAction({ deviceId: DEVICE_B }));
        flushAutomergeStorageWrites();
        clearUndoHistory();

        const restoreMemberships: AppAction = {
            type: 'restoreTrackGroupMemberships',
            payload: {
                expected: [],
                replacement: [],
                expectedParents: [{ trackId: TRACK_B, parentId: FOLDER_ID }],
                replacementParents: [{ trackId: TRACK_B, parentId: null }],
                removeFolderId: FOLDER_ID,
            },
        };
        const addAction = addProcessorAction({ processorId: 'new-processor' });
        const result = await executeAppActionBatch([restoreMemberships, addAction], {
            commandEnvelopes: [compileAnyEnvelope(restoreMemberships, GROUP_ID), compileEnvelope(addAction, GROUP_ID)],
            groupId: GROUP_ID,
        });
        flushAutomergeStorageWrites();

        expect(result.status).toBe('conflicted');
        expect(trackStore.value?.selectedTrackId).toBe(FOLDER_ID);
        expect(trackStore.value?.tracks.some((track) => track.id === FOLDER_ID)).toBe(true);
        expect(readYeastRack(DEVICE_A).processors.map((processor) => processor.id)).toEqual([PROCESSOR_ID]);
        expect(readYeastRack(DEVICE_B).processors.map((processor) => processor.id)).toEqual([PROCESSOR_ID]);
    });

    it('conflicts before discarding the selected rack can retarget a device-less envelope', async () => {
        seedTwoYeastTracksSelectedA();
        trackStore.set({
            tracks: trackStore.value?.tracks ?? [],
            selectedTrackId: TRACK_B,
            ghostClips: [],
        });
        yeastStore.hydrate();
        setActiveYeastDevice(null);

        await executeAppAction(addProcessorAction({ deviceId: DEVICE_A }));
        await executeAppAction(addProcessorAction({ deviceId: DEVICE_B }));
        flushAutomergeStorageWrites();
        clearUndoHistory();

        const discardCreatedTracks: AppAction = {
            type: 'discardCreatedTracks',
            payload: { trackIds: [TRACK_B] },
        };
        const addAction = addProcessorAction({ processorId: 'new-processor' });
        const result = await executeAppActionBatch([discardCreatedTracks, addAction], {
            commandEnvelopes: [
                compileAnyEnvelope(discardCreatedTracks, GROUP_ID),
                compileEnvelope(addAction, GROUP_ID),
            ],
            groupId: GROUP_ID,
        });
        flushAutomergeStorageWrites();

        expect(result.status).toBe('conflicted');
        expect(trackStore.value?.selectedTrackId).toBe(TRACK_B);
        expect(trackStore.value?.tracks.some((track) => track.id === TRACK_B)).toBe(true);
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
