import { change, clone, from, merge, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { batchStoreUpdates } from '#/infra/store/createStore';
import {
    configureAutomergeStoragePort,
    createAutomergeStoragePreview,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, undoHistoryStore } from '#/modules/Command/stores';
import {
    executeAppAction,
    executeAppActionBatch,
    executeUserAppAction,
    isAppActionConflictError,
    redo,
    registerProductionCommandHandlers,
    startMacroRecording,
    stopMacroRecording,
    undo,
} from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { applyYeastRuntimeProjection, setYeastRuntimeProjection } from '../../engine/yeastRuntime';
import { createDefaultPattern, defaultStep } from '../../models/ArpPattern';
import {
    getActiveYeastDeviceId,
    LEGACY_SHARED_RACK_DEVICE_ID,
    readAllYeastRackEntries,
    readYeastRack,
    setActiveYeastDevice,
    writeYeastRackForDevice,
    yeastStore,
} from '../../stores/yeastStore';
import { commitYeastDeviceRack } from '../../useCases/commitYeastDeviceRack';
import { handleAddYeastProcessor } from '../addYeastProcessor';
import { handleRemoveYeastProcessor } from '../removeYeastProcessor';
import { handleSetYeastArpPattern } from '../setYeastArpPattern';
import { handleSetYeastProcessorBypass } from '../setYeastProcessorBypass';
import { handleSetYeastProcessorParam } from '../setYeastProcessorParam';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

// Restoring a track re-arms its input monitoring through a project-access port this fixture does not register.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    rearmCommittedTrackInputMonitoring: vi.fn(async () => undefined),
}));

vi.mock('../../engine/yeastRuntime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../engine/yeastRuntime')>()),
    setYeastRuntimeProjection: vi.fn(),
    applyYeastRuntimeProjection: vi.fn(async () => {}),
    getYeastRuntimeStatus: () => 'ready',
    getYeastRuntimeError: () => undefined,
}));

/** One processor as the v2 slot stores it: a tombstone flag beside the processor's value. Only the fields read here. */
type StoredProcessorEntry = {
    deleted: boolean;
    order?: number;
    value: { id: string; type: string; name: string; bypassed: boolean; params: Record<string, unknown> };
};
type StoredRack = { processors: Record<string, StoredProcessorEntry> };
/** A device rack may be absent from the slot, so the racks record is partial. */
type StoredYeastSlot = { schemaVersion: number; racks: Partial<Record<string, StoredRack>> };
type RootDocument = { yeast?: StoredYeastSlot };

const DEVICE_A = 'yeast-device-a';
const DEVICE_B = 'yeast-device-b';
const TRACK_A = 'midi-track-a';
const TRACK_B = 'midi-track-b';
const PROCESSOR_ID = 'arp-on-b';
const INITIAL_RATE = 8;
const EDITED_RATE = 14;

function createYeastTrack(trackId: string, deviceId: string): ReturnType<typeof createTrack> {
    return {
        ...createTrack({
            id: trackId,
            initialAlternativeId: `${trackId}-alt`,
            name: trackId,
            kind: 'midi',
            withoutDefaultDevice: true,
        }),
        devices: [{ id: deviceId, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
    };
}

function selectTrack(trackId: string): void {
    const current = trackStore.value;
    if (!current) {
        throw new Error('Expected a hydrated track store');
    }
    trackStore.set({ ...current, selectedTrackId: trackId });
}

function rateOn(deviceId: string): number | undefined {
    return readYeastRack(deviceId).processors.find((entry) => entry.id === PROCESSOR_ID)?.params?.rate_denom;
}

function rateOnB(): number | undefined {
    return rateOn(DEVICE_B);
}

type YeastProcessor = ReturnType<typeof readYeastRack>['processors'][number];

function processorOnB(processorId: string): YeastProcessor {
    const found = readYeastRack(DEVICE_B).processors.find((entry) => entry.id === processorId);
    if (!found) {
        throw new Error(`Expected processor ${processorId} on device B`);
    }
    return structuredClone(found);
}

function processorOnA(processorId: string): YeastProcessor {
    const found = readYeastRack(DEVICE_A).processors.find((entry) => entry.id === processorId);
    if (!found) {
        throw new Error(`Expected processor ${processorId} on device A`);
    }
    return structuredClone(found);
}

const SECOND_PROCESSOR_ID = 'velocity-on-b';

async function addArpeggiator(): Promise<void> {
    await executeAppAction({
        type: 'addYeastProcessor',
        payload: { processorId: PROCESSOR_ID, type: 'arpeggiator', name: 'Arpeggiator' },
    });
}

/**
 * Seeds rack B with an Arpeggiator holding an explicit pattern, then a Velocity processor, and leaves rack A
 * active and empty. The explicit pattern makes a pattern edit's undo restore stored keys, not implicit defaults.
 */
async function seedRackBThenActivateA(): Promise<void> {
    setActiveYeastDevice(DEVICE_B);
    await addArpeggiator();
    await executeAppAction({
        type: 'setYeastArpPattern',
        payload: { processorId: PROCESSOR_ID, steps: patternWithFirstVelocity(99), deviceId: DEVICE_B },
    });
    await executeAppAction({
        type: 'addYeastProcessor',
        payload: { processorId: SECOND_PROCESSOR_ID, type: 'velocity', name: 'Velocity' },
    });
    flushAutomergeStorageWrites();
    setActiveYeastDevice(DEVICE_A);
}

const ADDED_PROCESSOR_ID = 'transposer-on-b';

/**
 * Seeds rack B as {@link seedRackBThenActivateA} does, then gives active rack A the same processor ids, as racks
 * duplicated before #7982 hold them: the Arpeggiator (with a different pattern), the Velocity processor, and the
 * id the add row puts on rack B.
 */
async function seedSharedIdRacksThenActivateA(): Promise<void> {
    await seedRackBThenActivateA();
    await addArpeggiator();
    await executeAppAction({
        type: 'setYeastArpPattern',
        payload: { processorId: PROCESSOR_ID, steps: patternWithFirstVelocity(77), deviceId: DEVICE_A },
    });
    await executeAppAction({
        type: 'addYeastProcessor',
        payload: { processorId: SECOND_PROCESSOR_ID, type: 'velocity', name: 'Velocity' },
    });
    await executeAppAction({
        type: 'addYeastProcessor',
        payload: { processorId: ADDED_PROCESSOR_ID, type: 'transposer', name: 'Transposer' },
    });
    flushAutomergeStorageWrites();
}

type RackSeed = { name: string; seed: () => Promise<void> };

const RACK_SEEDS: RackSeed[] = [
    { name: 'rack A holds none of their processor ids', seed: seedRackBThenActivateA },
    { name: 'rack A holds the same processor ids', seed: seedSharedIdRacksThenActivateA },
];

function setParamOn(deviceId: string, paramId: string, value: number): AppAction {
    return {
        type: 'setYeastProcessorParam',
        payload: { processorId: PROCESSOR_ID, paramId, value, deviceId },
    };
}

function setParamOnB(paramId: string, value: number): AppAction {
    return setParamOn(DEVICE_B, paramId, value);
}

/** An edit naming no device, as a macro recorded before edits named their device replays it. */
function unnamedParamAction(value: number): AppAction {
    return { type: 'setYeastProcessorParam', payload: { processorId: PROCESSOR_ID, paramId: 'rate_denom', value } };
}

function removeArpeggiatorOnB(removed: YeastProcessor): AppAction {
    return {
        type: 'removeYeastProcessor',
        payload: { processorId: PROCESSOR_ID, expectedProcessor: removed, expectedIndex: 0, deviceId: DEVICE_B },
    };
}

/** History recorded before inverses named their device: the actions below carry no `deviceId`. */
function legacyParamAction(value: number, expectedValue: number): AppAction {
    return {
        type: 'setYeastProcessorParam',
        payload: { processorId: PROCESSOR_ID, paramId: 'rate_denom', value, expectedValue },
    };
}

function legacyRestoreAction(removed: YeastProcessor): AppAction {
    return {
        type: 'addYeastProcessor',
        payload: {
            processorId: PROCESSOR_ID,
            type: 'arpeggiator',
            name: removed.name,
            restore: { processor: removed, atIndex: 0, grooveAssignments: [] },
        },
    };
}

function legacyRemoveAction(removed: YeastProcessor): AppAction {
    return {
        type: 'removeYeastProcessor',
        payload: { processorId: PROCESSOR_ID, expectedProcessor: removed, expectedIndex: 0 },
    };
}

/** Leaves only the newest undo entry on the history, with its inverse and redo replaced; returns its id. */
function replaceHistoryWithLegacyEntry(inverseAction: AppAction, redoAction: AppAction): string {
    const history = undoHistoryStore.value;
    const entry = history?.past.at(-1);
    if (!history || entry?.kind !== 'action') {
        throw new Error('Expected an action entry on top of the undo stack');
    }
    undoHistoryStore.set({ ...history, past: [{ ...entry, inverseAction, redoAction }], future: [] });
    return entry.id;
}

function patternWithFirstVelocity(velocity: number): ReturnType<typeof createDefaultPattern> {
    const steps = createDefaultPattern(8);
    steps[0] = { ...defaultStep(), velocity };
    return steps;
}

/** Each forward edit names rack B while rack A is active, so the edit, its undo and its redo all address a non-active rack. */
type RackEditRow = { name: string; action: () => AppAction };

const RACK_EDIT_ROWS: RackEditRow[] = [
    { name: 'setYeastProcessorParam', action: () => setParamOnB('rate_denom', EDITED_RATE) },
    {
        name: 'setYeastArpPattern',
        action: () => ({
            type: 'setYeastArpPattern',
            payload: { processorId: PROCESSOR_ID, steps: patternWithFirstVelocity(64), deviceId: DEVICE_B },
        }),
    },
    {
        name: 'setYeastProcessorBypass',
        action: () => ({
            type: 'setYeastProcessorBypass',
            payload: { processorId: PROCESSOR_ID, bypassed: true, expectedBypassed: false, deviceId: DEVICE_B },
        }),
    },
    {
        name: 'addYeastProcessor',
        action: () => ({
            type: 'addYeastProcessor',
            payload: { processorId: ADDED_PROCESSOR_ID, type: 'transposer', name: 'Transposer', deviceId: DEVICE_B },
        }),
    },
    {
        name: 'removeYeastProcessor',
        action: () => ({
            type: 'removeYeastProcessor',
            payload: {
                processorId: PROCESSOR_ID,
                expectedProcessor: processorOnB(PROCESSOR_ID),
                expectedIndex: 0,
                deviceId: DEVICE_B,
            },
        }),
    },
    {
        name: 'reorderYeastProcessor',
        action: () => ({
            type: 'reorderYeastProcessor',
            payload: {
                processorId: PROCESSOR_ID,
                toIndex: 1,
                expectedOrder: [PROCESSOR_ID, SECOND_PROCESSOR_ID],
                deviceId: DEVICE_B,
            },
        }),
    },
];

/** One atomic batch editing the same field of the same processor id on rack A and on rack B, each naming its device. */
type CrossDeviceBatchRow = { name: string; actions: () => AppAction[] };

function bypassArpeggiatorOn(deviceId: string): AppAction {
    return {
        type: 'setYeastProcessorBypass',
        payload: { processorId: PROCESSOR_ID, bypassed: true, expectedBypassed: false, deviceId },
    };
}

function moveArpeggiatorDownOn(deviceId: string): AppAction {
    return {
        type: 'reorderYeastProcessor',
        payload: {
            processorId: PROCESSOR_ID,
            toIndex: 1,
            expectedOrder: readYeastRack(deviceId).processors.map((entry) => entry.id),
            deviceId,
        },
    };
}

const CROSS_DEVICE_BATCH_ROWS: CrossDeviceBatchRow[] = [
    {
        name: 'one parameter',
        actions: () => [setParamOn(DEVICE_A, 'rate_denom', 12), setParamOn(DEVICE_B, 'rate_denom', 14)],
    },
    { name: 'the bypass flag', actions: () => [bypassArpeggiatorOn(DEVICE_A), bypassArpeggiatorOn(DEVICE_B)] },
    { name: 'the order', actions: () => [moveArpeggiatorDownOn(DEVICE_A), moveArpeggiatorDownOn(DEVICE_B)] },
];

type ActivationRow = { name: string; activateDeviceA: () => void; pinBeforeEdit: boolean };

const ACTIVATION_ROWS: ActivationRow[] = [
    {
        name: 'opening the other device panel pins it',
        pinBeforeEdit: true,
        activateDeviceA: () => setActiveYeastDevice(DEVICE_A),
    },
    {
        name: 'no panel is open and selection moves to the other track',
        pinBeforeEdit: false,
        activateDeviceA: () => selectTrack(TRACK_A),
    },
];

describe('undoing a Yeast edit while another Yeast device is active', () => {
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
                document = change(document, (draft) => changeFn(draft));
            },
        });
        trackStore.set({
            tracks: [createYeastTrack(TRACK_A, DEVICE_A), createYeastTrack(TRACK_B, DEVICE_B)],
            selectedTrackId: TRACK_B,
            ghostClips: [],
        });
        yeastStore.hydrate();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it.each(ACTIVATION_ROWS)(
        'restores the edited rate on its own device when $name',
        async ({ activateDeviceA, pinBeforeEdit }) => {
            if (pinBeforeEdit) {
                setActiveYeastDevice(DEVICE_B);
            }
            await executeAppAction({
                type: 'addYeastProcessor',
                payload: { processorId: PROCESSOR_ID, type: 'arpeggiator', name: 'Arpeggiator' },
            });
            expect(rateOnB()).toBe(INITIAL_RATE);
            await executeAppAction({
                type: 'setYeastProcessorParam',
                payload: { processorId: PROCESSOR_ID, paramId: 'rate_denom', value: EDITED_RATE, deviceId: DEVICE_B },
            });
            flushAutomergeStorageWrites();
            expect(rateOnB()).toBe(EDITED_RATE);
            const rackABefore = structuredClone(readYeastRack(DEVICE_A));
            const pastBefore = undoHistoryStore.value?.past.length;

            activateDeviceA();
            expect(yeastStore.value?.processors.some((entry) => entry.id === PROCESSOR_ID)).toBe(false);

            await undo();
            flushAutomergeStorageWrites();

            expect(rateOnB()).toBe(INITIAL_RATE);
            expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
            expect(undoHistoryStore.value?.past.length).toBe((pastBefore ?? 0) - 1);
            expect(undoHistoryStore.value?.future).toHaveLength(1);

            await redo();
            flushAutomergeStorageWrites();
            expect(rateOnB()).toBe(EDITED_RATE);
            expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
        }
    );

    describe.each(RACK_SEEDS)('when $name', ({ seed }) => {
        it.each(RACK_EDIT_ROWS)(
            '$name edits, undoes and redoes rack B while rack A stays active and untouched',
            async ({ action }) => {
                await seed();
                const rackABefore = structuredClone(readYeastRack(DEVICE_A));
                const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
                const storedABefore = storedRackOf(DEVICE_A);
                vi.mocked(setYeastRuntimeProjection).mockClear();
                vi.mocked(applyYeastRuntimeProjection).mockClear();

                await executeAppAction(action());
                flushAutomergeStorageWrites();
                const rackBEdited = structuredClone(readYeastRack(DEVICE_B));
                expect(rackBEdited).not.toEqual(rackBBefore);
                expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
                expect(storedRackOf(DEVICE_A)).toEqual(storedABefore);

                await undo();
                flushAutomergeStorageWrites();
                expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
                expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
                expect(storedRackOf(DEVICE_A)).toEqual(storedABefore);
                expect(undoHistoryStore.value?.future).toHaveLength(1);

                await redo();
                flushAutomergeStorageWrites();
                expect(readYeastRack(DEVICE_B)).toEqual(rackBEdited);
                expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
                expect(storedRackOf(DEVICE_A)).toEqual(storedABefore);

                // The edits never moved the active rack or played rack B through the runtime.
                expect(getActiveYeastDeviceId()).toBe(DEVICE_A);
                expect(yeastStore.value?.processors).toEqual(rackABefore.processors);
                expect(setYeastRuntimeProjection).not.toHaveBeenCalled();
                expect(applyYeastRuntimeProjection).not.toHaveBeenCalled();
            }
        );
    });

    it.each(CROSS_DEVICE_BATCH_ROWS)(
        'plans an atomic batch editing $name on both racks per rack, so undo and redo restore each rack exactly',
        async ({ actions }) => {
            await seedSharedIdRacksThenActivateA();
            expect(readYeastRack(DEVICE_A).processors.map((entry) => entry.id)).toEqual([
                PROCESSOR_ID,
                SECOND_PROCESSOR_ID,
                ADDED_PROCESSOR_ID,
            ]);
            const rackABefore = structuredClone(readYeastRack(DEVICE_A));
            const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
            const storedABefore = storedRackOf(DEVICE_A);
            const storedBBefore = storedRackOf(DEVICE_B);

            await executeAppActionBatch(actions(), {
                source: 'prompt',
                requireCompensation: true,
                groupId: 'cross-device-batch',
                groupLabel: 'Cross-device batch',
            });
            flushAutomergeStorageWrites();
            const rackAEdited = structuredClone(readYeastRack(DEVICE_A));
            const rackBEdited = structuredClone(readYeastRack(DEVICE_B));
            expect(rackAEdited).not.toEqual(rackABefore);
            expect(rackBEdited).not.toEqual(rackBBefore);
            const storedAEdited = storedRackOf(DEVICE_A);
            const storedBEdited = storedRackOf(DEVICE_B);
            // The document holds each rack's own edit, so neither write landed in the other device's key.
            expect(storedAEdited).not.toEqual(storedABefore);
            expect(storedBEdited).not.toEqual(storedBBefore);

            await undo();
            flushAutomergeStorageWrites();
            expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
            expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
            expect(storedRackOf(DEVICE_A)).toEqual(storedABefore);
            expect(storedRackOf(DEVICE_B)).toEqual(storedBBefore);

            await redo();
            flushAutomergeStorageWrites();
            expect(readYeastRack(DEVICE_A)).toEqual(rackAEdited);
            expect(readYeastRack(DEVICE_B)).toEqual(rackBEdited);
            expect(storedRackOf(DEVICE_A)).toEqual(storedAEdited);
            expect(storedRackOf(DEVICE_B)).toEqual(storedBEdited);
        }
    );

    it('rolls back both racks and records nothing when a batch editing each is cancelled before its last step', async () => {
        await seedSharedIdRacksThenActivateA();
        flushAutomergeStorageWrites();
        const storedABefore = storedRackOf(DEVICE_A);
        const storedBBefore = storedRackOf(DEVICE_B);
        const slotBefore = yeastSlotSnapshot();
        const history = structuredClone(undoHistoryStore.value);

        // Authority is checked once at admission and before each step, so the fourth check precedes the third step.
        let authorityChecks = 0;
        const result = await executeAppActionBatch(
            [
                setParamOn(DEVICE_A, 'rate_denom', 12),
                setParamOn(DEVICE_B, 'rate_denom', EDITED_RATE),
                bypassArpeggiatorOn(DEVICE_A),
            ],
            {
                source: 'prompt',
                requireCompensation: true,
                shouldExecute: () => {
                    authorityChecks += 1;
                    return authorityChecks < 4;
                },
            }
        );
        flushAutomergeStorageWrites();

        // Both edits ran before the fourth check refused the third step.
        expect(authorityChecks).toBe(4);
        expect(result.status).toBe('cancelled');
        expect(rateOn(DEVICE_A)).not.toBe(12);
        expect(rateOnB()).toBe(INITIAL_RATE);
        expect(storedRackOf(DEVICE_A)).toEqual(storedABefore);
        expect(storedRackOf(DEVICE_B)).toEqual(storedBBefore);
        expect(yeastSlotSnapshot()).toEqual(slotBefore);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it('binds a batched removal naming no device to the active rack, so it cannot touch rack B and is the step refused', async () => {
        await seedRackBThenActivateA();
        const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
        // The removal names no device, so the batch binds it to the active rack A, which does not hold the processor.
        const unnamedRemoval: AppAction = {
            type: 'removeYeastProcessor',
            payload: { processorId: PROCESSOR_ID, expectedProcessor: processorOnB(PROCESSOR_ID), expectedIndex: 0 },
        };

        const result = await executeAppActionBatch([setParamOnB('rate_denom', EDITED_RATE), unnamedRemoval], {
            source: 'prompt',
        });
        flushAutomergeStorageWrites();

        if (result.status !== 'conflicted') {
            throw new Error(`Expected the batch to be conflicted, got ${result.status}`);
        }
        expect(result.reason).toContain('removeYeastProcessor');
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
    });

    it('refuses the edit of rack B beside a removal naming a deleted device, since that removal might edit rack B', async () => {
        await seedSharedIdRacksThenActivateA();
        const removed = processorOnA(PROCESSOR_ID);
        const removal: AppAction = {
            type: 'removeYeastProcessor',
            payload: { processorId: PROCESSOR_ID, expectedProcessor: removed, expectedIndex: 0, deviceId: DEVICE_A },
        };
        const current = trackStore.value;
        if (!current) {
            throw new Error('Expected a hydrated track store');
        }
        // Rack A's device leaves the project, so the removal's rack resolves to nothing.
        trackStore.set({ ...current, tracks: current.tracks.filter((track) => track.id !== TRACK_A) });
        const slotBefore = structuredClone(document.yeast ?? null);

        const result = await executeAppActionBatch([setParamOnB('rate_denom', EDITED_RATE), removal], {
            source: 'prompt',
        });
        flushAutomergeStorageWrites();

        if (result.status !== 'conflicted') {
            throw new Error(`Expected the batch to be conflicted, got ${result.status}`);
        }
        // The edit is the step refused: its rack is judged against a neighbour whose rack is unknown.
        expect(result.reason).toContain('setYeastProcessorParam');
        expect(structuredClone(document.yeast ?? null)).toEqual(slotBefore);
        expect(rateOnB()).toBe(INITIAL_RATE);
    });

    it('undoes and redoes a grouped batch and a coalesced gesture on rack B whole', async () => {
        await seedRackBThenActivateA();
        const rackABefore = structuredClone(readYeastRack(DEVICE_A));
        const rackBBefore = structuredClone(readYeastRack(DEVICE_B));

        await executeAppActionBatch([setParamOnB('rate_denom', EDITED_RATE), setParamOnB('gate', 0.3)], {
            source: 'prompt',
            requireCompensation: true,
            groupId: 'rack-b-batch',
            groupLabel: 'Rack B batch',
        });
        flushAutomergeStorageWrites();
        const rackBAfterBatch = structuredClone(readYeastRack(DEVICE_B));
        await executeAppAction(setParamOnB('swing', 0.1));
        await executeAppAction(setParamOnB('swing', 0.2), { coalesceWithPrevious: true });
        flushAutomergeStorageWrites();
        const rackBAfterGesture = structuredClone(readYeastRack(DEVICE_B));
        expect(rackBAfterBatch.processors[0]?.params).toMatchObject({ rate_denom: EDITED_RATE, gate: 0.3 });
        expect(rackBAfterGesture.processors[0]?.params).toMatchObject({ swing: 0.2 });

        await undo();
        flushAutomergeStorageWrites();
        expect(readYeastRack(DEVICE_B)).toEqual(rackBAfterBatch);
        await undo();
        flushAutomergeStorageWrites();
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
        expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);

        await redo();
        flushAutomergeStorageWrites();
        expect(readYeastRack(DEVICE_B)).toEqual(rackBAfterBatch);
        await redo();
        flushAutomergeStorageWrites();
        expect(readYeastRack(DEVICE_B)).toEqual(rackBAfterGesture);
        expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
    });

    it('refuses an edit naming a deleted Yeast device instead of applying it to the active rack', async () => {
        await seedRackBThenActivateA();
        // Rack A carries the same processor id, so a fallback to the active rack would apply the edit there.
        await addArpeggiator();
        flushAutomergeStorageWrites();
        const current = trackStore.value;
        if (!current) {
            throw new Error('Expected a hydrated track store');
        }
        trackStore.set({
            ...current,
            tracks: current.tracks.map((track) => (track.id === TRACK_B ? { ...track, devices: [] } : track)),
        });
        const rackABefore = structuredClone(readYeastRack(DEVICE_A));
        const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
        const pastBefore = undoHistoryStore.value?.past.length;

        await expect(executeAppAction(setParamOnB('rate_denom', EDITED_RATE))).rejects.toThrow(
            'Action conflicts with current project state: setYeastProcessorParam'
        );
        flushAutomergeStorageWrites();

        expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
        expect(undoHistoryStore.value?.past.length).toBe(pastBefore);
    });

    it("refuses an undo while its device's track is deleted, then undoes it on the restored device only", async () => {
        await seedSharedIdRacksThenActivateA();
        const current = trackStore.value;
        if (!current) {
            throw new Error('Expected a hydrated track store');
        }
        await executeAppAction(setParamOnB('rate_denom', EDITED_RATE));
        flushAutomergeStorageWrites();
        const history = undoHistoryStore.value;
        const entry = history?.past.at(-1);
        if (!history || !entry) {
            throw new Error('Expected the edit on top of the undo stack');
        }
        // Only the edit stays, so a refused undo has no older entry to step over to.
        undoHistoryStore.set({ past: [entry], future: [] });
        const entryId = entry.id;
        // A peer deletes rack B's track: the device leaves the project, its stored rack stays.
        trackStore.set({ ...current, tracks: current.tracks.filter((track) => track.id !== TRACK_B) });
        const rackABefore = structuredClone(readYeastRack(DEVICE_A));
        vi.mocked(notifyUser).mockClear();

        const refused = await undo();
        flushAutomergeStorageWrites();

        // Rack A holds the same processor id, so a fallback to the active rack would pass the inverse's guard.
        expect(refused.headConsumed).toBe(false);
        expect(undoHistoryStore.value?.past.at(-1)?.id).toBe(entryId);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Cannot undo'), 'warning');
        expect(rateOnB()).toBe(EDITED_RATE);
        expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);

        // Restoring the track brings the same device id back with its stored rack.
        trackStore.set(current);
        const undone = await undo();
        flushAutomergeStorageWrites();

        expect(undone.headConsumed).toBe(true);
        expect(rateOnB()).toBe(INITIAL_RATE);
        expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
    });

    it('refuses an undo of a rack edit while its track is removed through removeTrack, then undoes it on the restored device only', async () => {
        await seedSharedIdRacksThenActivateA();
        await executeAppAction(setParamOnB('rate_denom', EDITED_RATE));
        flushAutomergeStorageWrites();
        const tracksBefore = structuredClone(trackStore.value?.tracks);
        // Removing a track tears down its engine strip and announces it; neither is the subject here.
        fillAudioEngineToken();
        setArrangementEventBus({ emit: async () => {} });
        await executeAppAction({ type: 'removeTrack', payload: { trackId: TRACK_B } });
        flushAutomergeStorageWrites();
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([TRACK_A]);
        const fullPast = undoHistoryStore.value?.past ?? [];
        const editEntry = fullPast.at(-2);
        if (fullPast.length < 2 || editEntry?.kind !== 'action' || editEntry.action.type !== 'setYeastProcessorParam') {
            throw new Error('Expected the rack edit under the track removal on the undo stack');
        }
        // The removal is the newer entry, so a real undo reaches it first. Setting it aside makes the rack
        // edit the head, as it is after a peer removes the track.
        undoHistoryStore.set({ past: [editEntry], future: [] });
        const rackABefore = structuredClone(readYeastRack(DEVICE_A));
        vi.mocked(notifyUser).mockClear();

        const refused = await undo();
        flushAutomergeStorageWrites();

        // Rack A holds the same processor id, so a fallback to the active rack would pass the inverse's guard.
        expect(refused.headConsumed).toBe(false);
        expect(undoHistoryStore.value?.past.at(-1)?.id).toBe(editEntry.id);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Cannot undo'), 'warning');
        expect(rateOnB()).toBe(EDITED_RATE);
        expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);

        undoHistoryStore.set({ past: fullPast, future: [] });
        await undo();
        flushAutomergeStorageWrites();
        expect(trackStore.value?.tracks).toEqual(tracksBefore);

        const undone = await undo();
        flushAutomergeStorageWrites();

        expect(undone.headConsumed).toBe(true);
        expect(rateOnB()).toBe(INITIAL_RATE);
        expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
    });

    /** The inverse the newest undo entry recorded for a parameter edit, which must name the device the edit landed on. */
    function recordedParamInverseDevice(): string | undefined {
        const entry = undoHistoryStore.value?.past.at(-1);
        if (
            entry?.kind !== 'action' ||
            entry.inverseAction === null ||
            entry.inverseAction.type !== 'setYeastProcessorParam'
        ) {
            throw new Error('Expected the edit to record a parameter edit as its inverse');
        }
        return entry.inverseAction.payload.deviceId;
    }

    it('lands a batched edit naming no device on the device active at dispatch although selection moves before it runs, and undoes it there', async () => {
        await seedSharedIdRacksThenActivateA();
        flushAutomergeStorageWrites();
        expect(rateOn(DEVICE_A)).toBe(INITIAL_RATE);
        expect(rateOnB()).toBe(INITIAL_RATE);

        const result = await executeAppActionBatch([unnamedParamAction(EDITED_RATE)], {
            source: 'prompt',
            requireCompensation: true,
            groupId: 'selection-moves',
            groupLabel: 'Selection moves',
            // Runs after the batch is described and before its first handler executes.
            authorizeFirstHandler: () => {
                setActiveYeastDevice(DEVICE_B);
                return null;
            },
        });
        flushAutomergeStorageWrites();

        expect(result.status).toBe('committed');
        expect(rateOn(DEVICE_A)).toBe(EDITED_RATE);
        expect(rateOnB()).toBe(INITIAL_RATE);

        await undo();
        flushAutomergeStorageWrites();
        expect(rateOn(DEVICE_A)).toBe(INITIAL_RATE);
        expect(rateOnB()).toBe(INITIAL_RATE);
    });

    it('lands a batched add naming no device on the device active at dispatch although selection moves before it runs, and undoes it there', async () => {
        await seedRackBThenActivateA();
        flushAutomergeStorageWrites();
        const hasAdded = (deviceId: string): boolean =>
            readYeastRack(deviceId).processors.some((entry) => entry.id === ADDED_PROCESSOR_ID);

        const result = await executeAppActionBatch(
            [
                {
                    type: 'addYeastProcessor',
                    payload: { processorId: ADDED_PROCESSOR_ID, type: 'transposer', name: 'Transposer' },
                },
            ],
            {
                source: 'prompt',
                groupId: 'selection-moves-add',
                groupLabel: 'Selection moves add',
                authorizeFirstHandler: () => {
                    setActiveYeastDevice(DEVICE_B);
                    return null;
                },
            }
        );
        flushAutomergeStorageWrites();

        expect(result.status, JSON.stringify(result)).toBe('committed');
        expect(hasAdded(DEVICE_A)).toBe(true);
        expect(hasAdded(DEVICE_B)).toBe(false);

        await undo();
        flushAutomergeStorageWrites();
        expect(hasAdded(DEVICE_A)).toBe(false);
        expect(hasAdded(DEVICE_B)).toBe(false);
    });

    it('records the device a fresh single edit naming none was bound to in its undo entry action', async () => {
        await seedSharedIdRacksThenActivateA();
        flushAutomergeStorageWrites();

        await executeAppAction(unnamedParamAction(EDITED_RATE));
        flushAutomergeStorageWrites();

        const entry = undoHistoryStore.value?.past.at(-1);
        const recorded = entry?.kind === 'action' ? entry.action : undefined;
        expect(recorded?.type === 'setYeastProcessorParam' ? recorded.payload.deviceId : undefined).toBe(DEVICE_A);
    });

    /** Fresh actions naming no device, each editing something rack A holds, built after the shared-id seed. */
    const FRESH_DEVICE_LESS_ROWS: { name: string; action: () => AppAction }[] = [
        { name: 'setYeastProcessorParam', action: () => unnamedParamAction(EDITED_RATE) },
        {
            name: 'setYeastProcessorBypass',
            action: () => ({
                type: 'setYeastProcessorBypass',
                payload: { processorId: PROCESSOR_ID, bypassed: true, expectedBypassed: false },
            }),
        },
        {
            name: 'setYeastArpPattern',
            action: () => ({
                type: 'setYeastArpPattern',
                payload: { processorId: PROCESSOR_ID, steps: patternWithFirstVelocity(64) },
            }),
        },
        {
            name: 'removeYeastProcessor',
            action: () => ({
                type: 'removeYeastProcessor',
                payload: {
                    processorId: PROCESSOR_ID,
                    expectedProcessor: processorOnA(PROCESSOR_ID),
                    expectedIndex: 0,
                },
            }),
        },
        {
            name: 'reorderYeastProcessor',
            action: () => ({
                type: 'reorderYeastProcessor',
                payload: {
                    processorId: PROCESSOR_ID,
                    toIndex: 1,
                    expectedOrder: readYeastRack(DEVICE_A).processors.map((entry) => entry.id),
                },
            }),
        },
        {
            name: 'addYeastProcessor',
            action: () => ({
                type: 'addYeastProcessor',
                payload: { processorId: 'added-fresh', type: 'transposer', name: 'Transposer' },
            }),
        },
    ];

    function boundDevice(action: AppAction | null | undefined): string | undefined {
        const payload: object = action?.payload ?? {};
        return 'deviceId' in payload && typeof payload.deviceId === 'string' ? payload.deviceId : undefined;
    }

    function lastRecordedEntry(): { action: AppAction | undefined; inverseAction: AppAction | null | undefined } {
        const entry = undoHistoryStore.value?.past.at(-1);
        if (entry?.kind !== 'action') {
            return { action: undefined, inverseAction: undefined };
        }
        return { action: entry.action, inverseAction: entry.inverseAction };
    }

    it.each(FRESH_DEVICE_LESS_ROWS)(
        'binds a batched $name naming no device to the device active at dispatch although selection moves, and undoes it there',
        async ({ action }) => {
            await seedSharedIdRacksThenActivateA();
            flushAutomergeStorageWrites();
            const rackABefore = structuredClone(readYeastRack(DEVICE_A));
            const rackBBefore = structuredClone(readYeastRack(DEVICE_B));

            const result = await executeAppActionBatch([action()], {
                source: 'prompt',
                groupId: 'selection-moves-each',
                groupLabel: 'Selection moves',
                // Runs after the batch is described and before its first handler executes.
                authorizeFirstHandler: () => {
                    setActiveYeastDevice(DEVICE_B);
                    return null;
                },
            });
            flushAutomergeStorageWrites();

            expect(result.status, JSON.stringify(result)).toBe('committed');
            expect(readYeastRack(DEVICE_A)).not.toEqual(rackABefore);
            expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
            const recorded = lastRecordedEntry();
            expect(boundDevice(recorded.action)).toBe(DEVICE_A);
            expect(boundDevice(recorded.inverseAction)).toBe(DEVICE_A);

            await undo();
            flushAutomergeStorageWrites();
            expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
            expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
        }
    );

    it.each(FRESH_DEVICE_LESS_ROWS)(
        'records a fresh single $name naming no device with the bound device on its action and inverse, and undoes it there after selection moves',
        async ({ action }) => {
            await seedSharedIdRacksThenActivateA();
            flushAutomergeStorageWrites();
            const rackABefore = structuredClone(readYeastRack(DEVICE_A));
            const rackBBefore = structuredClone(readYeastRack(DEVICE_B));

            await executeAppAction(action());
            flushAutomergeStorageWrites();

            expect(readYeastRack(DEVICE_A)).not.toEqual(rackABefore);
            expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
            const recorded = lastRecordedEntry();
            expect(boundDevice(recorded.action)).toBe(DEVICE_A);
            expect(boundDevice(recorded.inverseAction)).toBe(DEVICE_A);

            setActiveYeastDevice(DEVICE_B);
            await undo();
            flushAutomergeStorageWrites();
            expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
            expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
        }
    );

    it('lands a fresh processor edit naming no device on the active rack only in a project with two Yeast devices, and its undo entry names that device', async () => {
        await seedRackBThenActivateA();
        await addArpeggiator();
        flushAutomergeStorageWrites();
        const rackBBefore = structuredClone(readYeastRack(DEVICE_B));

        await executeAppAction(unnamedParamAction(EDITED_RATE));
        flushAutomergeStorageWrites();

        expect(rateOn(DEVICE_A)).toBe(EDITED_RATE);
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
        expect(recordedParamInverseDevice()).toBe(DEVICE_A);

        await undo();
        flushAutomergeStorageWrites();

        expect(rateOn(DEVICE_A)).toBe(INITIAL_RATE);
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
    });

    const UNNAMED_FRESH_EDIT_ROWS: RackEditRow[] = [
        {
            name: 'setYeastArpPattern',
            action: () => ({
                type: 'setYeastArpPattern',
                payload: { processorId: PROCESSOR_ID, steps: patternWithFirstVelocity(64) },
            }),
        },
        {
            name: 'setYeastProcessorBypass',
            action: () => ({
                type: 'setYeastProcessorBypass',
                payload: { processorId: PROCESSOR_ID, bypassed: true, expectedBypassed: false },
            }),
        },
        {
            name: 'reorderYeastProcessor',
            action: () => ({
                type: 'reorderYeastProcessor',
                payload: {
                    processorId: PROCESSOR_ID,
                    toIndex: 1,
                    expectedOrder: [PROCESSOR_ID, SECOND_PROCESSOR_ID],
                },
            }),
        },
        {
            name: 'removeYeastProcessor',
            action: () => ({
                type: 'removeYeastProcessor',
                payload: {
                    processorId: PROCESSOR_ID,
                    expectedProcessor: structuredClone(
                        readYeastRack(DEVICE_A).processors.find((entry) => entry.id === PROCESSOR_ID) ?? {
                            id: PROCESSOR_ID,
                            type: 'arpeggiator',
                            name: 'Arpeggiator',
                            bypassed: false,
                        }
                    ),
                    expectedIndex: 0,
                },
            }),
        },
    ];

    it.each(UNNAMED_FRESH_EDIT_ROWS)(
        'lands a fresh $name naming no device on the active rack only, and its undo entry names that device',
        async ({ action }) => {
            await seedRackBThenActivateA();
            await addArpeggiator();
            // An explicit pattern, so the pattern edit's undo restores stored keys, not implicit defaults.
            await executeAppAction({
                type: 'setYeastArpPattern',
                payload: { processorId: PROCESSOR_ID, steps: patternWithFirstVelocity(99), deviceId: DEVICE_A },
            });
            await executeAppAction({
                type: 'addYeastProcessor',
                payload: { processorId: SECOND_PROCESSOR_ID, type: 'velocity', name: 'Velocity' },
            });
            flushAutomergeStorageWrites();
            const rackABefore = structuredClone(readYeastRack(DEVICE_A));
            const rackBBefore = structuredClone(readYeastRack(DEVICE_B));

            await executeAppAction(action());
            flushAutomergeStorageWrites();

            expect(readYeastRack(DEVICE_A)).not.toEqual(rackABefore);
            expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
            const entry = undoHistoryStore.value?.past.at(-1);
            if (entry?.kind !== 'action' || entry.inverseAction === null) {
                throw new Error('Expected the edit to record an inverse');
            }
            const inversePayload = entry.inverseAction.payload;
            expect(
                inversePayload !== undefined && 'deviceId' in inversePayload ? inversePayload.deviceId : undefined
            ).toBe(DEVICE_A);

            await undo();
            flushAutomergeStorageWrites();

            expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
            expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
        }
    );

    // A fresh dispatch's `isNoop` reads the active rack, so it reports a device-less edit that changes nothing as
    // already done while the project holds two racks, and nothing is recorded.
    const UNCHANGING_FRESH_EDIT_ROWS: RackEditRow[] = [
        { name: 'setYeastProcessorParam', action: () => unnamedParamAction(INITIAL_RATE) },
        {
            name: 'setYeastProcessorBypass',
            action: () => ({
                type: 'setYeastProcessorBypass',
                payload: { processorId: PROCESSOR_ID, bypassed: false, expectedBypassed: false },
            }),
        },
        {
            name: 'setYeastArpPattern',
            action: () => ({
                type: 'setYeastArpPattern',
                payload: { processorId: PROCESSOR_ID, steps: patternWithFirstVelocity(99) },
            }),
        },
        {
            name: 'reorderYeastProcessor',
            action: () => ({
                type: 'reorderYeastProcessor',
                payload: {
                    processorId: PROCESSOR_ID,
                    toIndex: 0,
                    expectedOrder: [PROCESSOR_ID, SECOND_PROCESSOR_ID],
                },
            }),
        },
    ];

    it.each(UNCHANGING_FRESH_EDIT_ROWS)(
        'records nothing and writes nothing for a fresh $name naming no device that changes nothing in a project with two Yeast devices',
        async ({ action }) => {
            await seedRackBThenActivateA();
            await addArpeggiator();
            await executeAppAction({
                type: 'setYeastArpPattern',
                payload: { processorId: PROCESSOR_ID, steps: patternWithFirstVelocity(99), deviceId: DEVICE_A },
            });
            await executeAppAction({
                type: 'addYeastProcessor',
                payload: { processorId: SECOND_PROCESSOR_ID, type: 'velocity', name: 'Velocity' },
            });
            flushAutomergeStorageWrites();
            const slotBefore = yeastSlotSnapshot();
            const history = structuredClone(undoHistoryStore.value);

            await executeAppAction(action());
            flushAutomergeStorageWrites();

            expect(yeastSlotSnapshot()).toEqual(slotBefore);
            expect(undoHistoryStore.value).toEqual(history);
        }
    );

    function bypassPrimaryUnnamed(): AppAction {
        return {
            type: 'setYeastProcessorBypass',
            payload: { processorId: PROCESSOR_ID, bypassed: true, expectedBypassed: false },
        };
    }

    // In a batch the unchanged step is skipped by `isNoop` beside a step that writes, so the batch lands.
    const UNCHANGING_STEP_IN_BATCH_ROWS: { name: string; unchanging: () => AppAction; changing: () => AppAction }[] = [
        {
            name: 'setYeastProcessorParam',
            unchanging: () => unnamedParamAction(INITIAL_RATE),
            changing: bypassPrimaryUnnamed,
        },
        {
            name: 'setYeastProcessorBypass',
            unchanging: () => ({
                type: 'setYeastProcessorBypass',
                payload: { processorId: PROCESSOR_ID, bypassed: false, expectedBypassed: false },
            }),
            changing: () => unnamedParamAction(EDITED_RATE),
        },
        {
            name: 'setYeastArpPattern',
            unchanging: () => ({
                type: 'setYeastArpPattern',
                payload: { processorId: PROCESSOR_ID, steps: patternWithFirstVelocity(99) },
            }),
            changing: bypassPrimaryUnnamed,
        },
        {
            name: 'reorderYeastProcessor',
            unchanging: () => ({
                type: 'reorderYeastProcessor',
                payload: {
                    processorId: PROCESSOR_ID,
                    toIndex: 0,
                    expectedOrder: [PROCESSOR_ID, SECOND_PROCESSOR_ID],
                },
            }),
            changing: bypassPrimaryUnnamed,
        },
    ];

    it.each(UNCHANGING_STEP_IN_BATCH_ROWS)(
        'skips an unchanged $name naming no device and writes the changing step beside it in a project with two Yeast devices',
        async ({ unchanging, changing }) => {
            await seedRackBThenActivateA();
            await addArpeggiator();
            await executeAppAction({
                type: 'setYeastArpPattern',
                payload: { processorId: PROCESSOR_ID, steps: patternWithFirstVelocity(99), deviceId: DEVICE_A },
            });
            await executeAppAction({
                type: 'addYeastProcessor',
                payload: { processorId: SECOND_PROCESSOR_ID, type: 'velocity', name: 'Velocity' },
            });
            flushAutomergeStorageWrites();
            const rackABefore = structuredClone(readYeastRack(DEVICE_A));
            const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
            const pastBefore = undoHistoryStore.value?.past.length ?? 0;

            const result = await executeAppActionBatch([unchanging(), changing()], {
                source: 'prompt',
                requireCompensation: true,
                groupId: 'unchanged-beside-changing',
                groupLabel: 'Unchanged beside changing',
            });
            flushAutomergeStorageWrites();

            expect(result.status).toBe('committed');
            const rackAEdited = structuredClone(readYeastRack(DEVICE_A));
            expect(rackAEdited).not.toEqual(rackABefore);
            expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
            expect(undoHistoryStore.value?.past.length).toBe(pastBefore + 1);

            await undo();
            flushAutomergeStorageWrites();
            expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
            expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
        }
    );

    it("lands a fresh processor edit naming no device on the one device's rack while a deleted device's rack is still stored", async () => {
        await seedRackBThenActivateA();
        await addArpeggiator();
        flushAutomergeStorageWrites();
        deleteYeastDeviceOnTrack(TRACK_B);
        expect(readAllYeastRackEntries().some((entry) => entry.deviceId === DEVICE_B)).toBe(true);

        await executeAppAction(unnamedParamAction(EDITED_RATE));
        flushAutomergeStorageWrites();

        expect(rateOn(DEVICE_A)).toBe(EDITED_RATE);
        expect(recordedParamInverseDevice()).toBe(DEVICE_A);
    });

    it('refuses a legacy param edit naming no device in a project with two Yeast devices although the active rack holds its processor', async () => {
        await seedRackBThenActivateA();
        await addArpeggiator();
        await executeAppAction(setParamOn(DEVICE_A, 'rate_denom', EDITED_RATE));
        flushAutomergeStorageWrites();
        const legacyEntryId = replaceHistoryWithLegacyEntry(
            legacyParamAction(INITIAL_RATE, EDITED_RATE),
            legacyParamAction(EDITED_RATE, INITIAL_RATE)
        );

        await expectLegacyUndoRefused(legacyEntryId);
        expect(rateOn(DEVICE_A)).toBe(EDITED_RATE);
    });

    it("refuses a legacy param edit naming no device while a deleted device's rack is still stored in a one-device project", async () => {
        await seedRackBThenActivateA();
        await addArpeggiator();
        await executeAppAction(setParamOn(DEVICE_A, 'rate_denom', EDITED_RATE));
        flushAutomergeStorageWrites();
        const legacyEntryId = replaceHistoryWithLegacyEntry(
            legacyParamAction(INITIAL_RATE, EDITED_RATE),
            legacyParamAction(EDITED_RATE, INITIAL_RATE)
        );
        deleteYeastDeviceOnTrack(TRACK_B);

        await expectLegacyUndoRefused(legacyEntryId);
        expect(rateOn(DEVICE_A)).toBe(EDITED_RATE);
    });

    it('refuses a fresh processor edit naming no device whose processor is not on the active rack', async () => {
        await seedRackBThenActivateA();
        // Rack B holds the processor and rack A, the active one, does not.
        flushAutomergeStorageWrites();
        const rackABefore = structuredClone(readYeastRack(DEVICE_A));
        const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
        const history = structuredClone(undoHistoryStore.value);
        const slotBefore = yeastSlotSnapshot();

        await expect(executeAppAction(unnamedParamAction(EDITED_RATE))).rejects.toThrow(
            'Action conflicts with current project state: setYeastProcessorParam'
        );
        flushAutomergeStorageWrites();

        expect(yeastSlotSnapshot()).toEqual(slotBefore);
        expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it('skips a fresh remove naming no device of a processor the active project rack no longer holds', async () => {
        await seedRackBThenActivateA();
        flushAutomergeStorageWrites();
        const removal = {
            type: 'removeYeastProcessor' as const,
            payload: { processorId: PROCESSOR_ID, expectedProcessor: processorOnB(PROCESSOR_ID), expectedIndex: 0 },
        };
        const slotBefore = yeastSlotSnapshot();
        const history = structuredClone(undoHistoryStore.value);

        // Rack A is active and empty, so a fresh dispatch finds the processor already gone.
        expect(handleRemoveYeastProcessor.isNoop?.(removal, {})).toBe(true);
        // Without a context nothing says the dispatch is fresh, so the strict rule refuses rather than skips.
        expect(handleRemoveYeastProcessor.isNoop?.(removal)).toBe(false);
        await executeAppAction(removal);
        flushAutomergeStorageWrites();

        expect(yeastSlotSnapshot()).toEqual(slotBefore);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it('refuses a fresh add naming no device in a project with no Yeast device', async () => {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        setActiveYeastDevice(null);
        yeastStore.hydrate();
        const history = structuredClone(undoHistoryStore.value);
        expect(document.yeast ?? null).toBeNull();

        await expect(
            executeAppAction({
                type: 'addYeastProcessor',
                payload: { processorId: PROCESSOR_ID, type: 'arpeggiator', name: 'Arpeggiator' },
            })
        ).rejects.toSatisfy(isAppActionConflictError);
        flushAutomergeStorageWrites();

        expect(undoHistoryStore.value).toEqual(history);
        expect(document.yeast ?? null).toBeNull();
    });

    it("refuses a fresh add naming no device while the pinned device's track is deleted and its rack is still stored", async () => {
        setActiveYeastDevice(DEVICE_A);
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: SECOND_PROCESSOR_ID, type: 'velocity', name: 'Velocity', deviceId: DEVICE_A },
        });
        flushAutomergeStorageWrites();
        const current = trackStore.value;
        if (!current) {
            throw new Error('Expected a hydrated track store');
        }
        // The panel stays pinned to device A after its track is deleted; its stored rack is now a leftover.
        trackStore.set({ ...current, tracks: current.tracks.filter((track) => track.id !== TRACK_A) });
        expect(getActiveYeastDeviceId()).toBe(DEVICE_A);
        const rackABefore = structuredClone(readYeastRack(DEVICE_A));
        const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
        const history = structuredClone(undoHistoryStore.value);
        const slotBefore = yeastSlotSnapshot();

        await expect(addArpeggiator()).rejects.toSatisfy(isAppActionConflictError);
        flushAutomergeStorageWrites();

        expect(yeastSlotSnapshot()).toEqual(slotBefore);
        expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it("adds a fresh processor naming no device to the active device's rack in a project with two Yeast devices, and its undo entry names that device", async () => {
        setActiveYeastDevice(DEVICE_A);
        const rackBBefore = structuredClone(readYeastRack(DEVICE_B));

        await addArpeggiator();
        flushAutomergeStorageWrites();

        expect(readYeastRack(DEVICE_A).processors.map((entry) => entry.id)).toEqual([PROCESSOR_ID]);
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
        const entry = undoHistoryStore.value?.past.at(-1);
        if (
            entry?.kind !== 'action' ||
            entry.inverseAction === null ||
            entry.inverseAction.type !== 'removeYeastProcessor'
        ) {
            throw new Error('Expected the add to record a remove as its inverse');
        }
        expect(entry.inverseAction.payload.deviceId).toBe(DEVICE_A);

        const undone = await undo();
        flushAutomergeStorageWrites();

        expect(undone.headConsumed).toBe(true);
        expect(readYeastRack(DEVICE_A).processors).toEqual([]);
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
    });

    it('plays a macro holding an unnamed Yeast edit onto the active rack in a project with two Yeast devices', async () => {
        await seedRackBThenActivateA();
        await addArpeggiator();
        flushAutomergeStorageWrites();
        macroStore.set({
            macros: [
                {
                    id: 'unnamed-yeast-macro',
                    name: 'Unnamed Yeast edit',
                    createdAt: 0,
                    actions: [setParamOn(DEVICE_A, 'rate_denom', 12), unnamedParamAction(EDITED_RATE)],
                },
            ],
            recording: false,
            currentRecording: [],
        });
        const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
        const slotBefore = yeastSlotSnapshot();
        vi.mocked(notifyUser).mockClear();

        await executeUserAppAction({ type: 'playMacro', payload: { macroId: 'unnamed-yeast-macro' } });
        flushAutomergeStorageWrites();

        // A macro step is a fresh action, not replayed history, so the unnamed step edits the active rack A
        // after the named step and writes nowhere else.
        expect(yeastSlotExcept(yeastSlotSnapshot(), DEVICE_A)).toEqual(yeastSlotExcept(slotBefore, DEVICE_A));
        expect(rateOn(DEVICE_A)).toBe(EDITED_RATE);
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('plays a macro recorded from an unnamed edit onto the device active when it was recorded, then refuses it once that device is deleted', async () => {
        await seedRackBThenActivateA();
        await addArpeggiator();
        flushAutomergeStorageWrites();
        macroStore.set({ macros: [], recording: false, currentRecording: [] });

        startMacroRecording();
        await executeAppAction(unnamedParamAction(EDITED_RATE));
        stopMacroRecording('Recorded on A');
        const recorded = macroStore.value?.macros[0]?.actions[0];
        expect(recorded?.type === 'setYeastProcessorParam' ? recorded.payload.deviceId : undefined).toBe(DEVICE_A);
        const macroId = macroStore.value?.macros[0]?.id ?? '';
        await executeAppAction(setParamOn(DEVICE_A, 'rate_denom', INITIAL_RATE));
        flushAutomergeStorageWrites();
        const rackBBefore = structuredClone(readYeastRack(DEVICE_B));

        // Another device is active at playback, but the recorded step names the device it was recorded on.
        setActiveYeastDevice(DEVICE_B);
        await executeUserAppAction({ type: 'playMacro', payload: { macroId } });
        flushAutomergeStorageWrites();
        expect(rateOn(DEVICE_A)).toBe(EDITED_RATE);
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);

        deleteYeastDeviceOnTrack(TRACK_A);
        const slotBefore = yeastSlotSnapshot();
        vi.mocked(notifyUser).mockClear();
        await executeUserAppAction({ type: 'playMacro', payload: { macroId } });
        flushAutomergeStorageWrites();
        expect(yeastSlotSnapshot()).toEqual(slotBefore);
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
    });

    it('rolls back an earlier edit on device B and names step 2 when a 2-step Yeast macro targets deleted device A', async () => {
        await seedRackBThenActivateA();
        await addArpeggiator();
        flushAutomergeStorageWrites();

        const macroId = 'yeast-atomic-rollback';
        macroStore.set({
            macros: [
                {
                    id: macroId,
                    name: 'Edit B then deleted A',
                    actions: [setParamOnB('rate_denom', EDITED_RATE), setParamOn(DEVICE_A, 'rate_denom', EDITED_RATE)],
                    createdAt: 0,
                },
            ],
            recording: false,
            currentRecording: [],
        });

        deleteYeastDeviceOnTrack(TRACK_A);
        const pastIdsBefore = (undoHistoryStore.value?.past ?? []).map((entry) => entry.id);
        const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
        const slotBefore = yeastSlotSnapshot();
        vi.mocked(notifyUser).mockClear();

        await executeUserAppAction({ type: 'playMacro', payload: { macroId } });
        flushAutomergeStorageWrites();

        expect(yeastSlotSnapshot()).toEqual(slotBefore);
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
        expect((undoHistoryStore.value?.past ?? []).map((entry) => entry.id)).toEqual(pastIdsBefore);
        expect(notifyUser).toHaveBeenCalledWith(
            expect.stringContaining('Step 2 of 2 (Set Yeast parameter)'),
            'warning'
        );
    });

    it('refuses a legacy inverse naming no device while rack B is the active device', async () => {
        await seedRackBThenActivateA();
        await executeAppAction(setParamOnB('rate_denom', EDITED_RATE));
        flushAutomergeStorageWrites();
        const legacyEntryId = replaceHistoryWithLegacyEntry(
            legacyParamAction(INITIAL_RATE, EDITED_RATE),
            legacyParamAction(EDITED_RATE, INITIAL_RATE)
        );
        setActiveYeastDevice(DEVICE_B);
        const rackABefore = structuredClone(readYeastRack(DEVICE_A));

        await expectLegacyUndoRefused(legacyEntryId);

        expect(rateOnB()).toBe(EDITED_RATE);
        expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
    });

    it('refuses a legacy inverse naming no device when both racks hold its processor', async () => {
        setActiveYeastDevice(DEVICE_A);
        await addArpeggiator();
        await executeAppAction(setParamOn(DEVICE_A, 'rate_denom', EDITED_RATE));
        setActiveYeastDevice(DEVICE_B);
        await addArpeggiator();
        await executeAppAction(setParamOnB('rate_denom', EDITED_RATE));
        flushAutomergeStorageWrites();
        // Racks duplicated before #7982 share processor ids, so rack A also satisfies the inverse's guard; rack B's
        // edit was recorded before inverses named a device.
        const legacyEntryId = replaceHistoryWithLegacyEntry(
            legacyParamAction(INITIAL_RATE, EDITED_RATE),
            legacyParamAction(EDITED_RATE, INITIAL_RATE)
        );
        setActiveYeastDevice(DEVICE_A);
        const rackABefore = structuredClone(readYeastRack(DEVICE_A));
        const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
        const slotBefore = yeastSlotSnapshot();
        vi.mocked(notifyUser).mockClear();

        const result = await undo();
        flushAutomergeStorageWrites();

        expect(yeastSlotSnapshot()).toEqual(slotBefore);
        expect(result.headConsumed).toBe(false);
        expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual([legacyEntryId]);
        expect(undoHistoryStore.value?.future).toEqual([]);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Cannot undo'), 'warning');
        expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
    });

    it('resolves no rack for a legacy edit carrying a recorded redo while both racks hold its processor', async () => {
        await seedSharedIdRacksThenActivateA();
        flushAutomergeStorageWrites();
        // Rack A is active and holds the processor at the value the edit expects, so the fresh rule would pick it.
        expect(rateOn(DEVICE_A)).toBe(INITIAL_RATE);
        const action = legacyParamAction(EDITED_RATE, INITIAL_RATE);
        if (action.type !== 'setYeastProcessorParam') {
            throw new Error('Expected a parameter action');
        }
        // A redo binds the recorded history without setting `replaysRecordedHistory`, so only `recordedRedo` marks it.
        const context = {
            actions: [action],
            actionIndex: 0,
            recordedRedo: { inverseAction: null, isCurrent: () => true },
        };

        expect(handleSetYeastProcessorParam.describe(action, context).inverseAction).toBeNull();
        expect(handleSetYeastProcessorParam.validate?.(action, context)).toBe(false);
        // The same action without the recorded redo is a fresh request on the active rack, which accepts it.
        const fresh = { actions: [action], actionIndex: 0 };
        expect(handleSetYeastProcessorParam.validate?.(action, fresh)).toBe(true);
    });

    it('materializes a device-less redo carrying only a recorded redo without binding it to the active device', async () => {
        await seedSharedIdRacksThenActivateA();
        await executeAppAction(setParamOnB('rate_denom', EDITED_RATE));
        await undo();
        flushAutomergeStorageWrites();
        const history = undoHistoryStore.value;
        const entry = history?.future[0];
        if (!history || entry?.kind !== 'action') {
            throw new Error('Expected the undone edit on the redo stack');
        }
        // The entry predates edits naming their device, so its redo names none. Command's recorded redo marks the
        // replay; no entry id rides along, as a replay Command does not issue through `redo()` carries none.
        const redoAction = legacyParamAction(EDITED_RATE, INITIAL_RATE);
        undoHistoryStore.set({
            past: [],
            future: [{ ...entry, inverseAction: legacyParamAction(INITIAL_RATE, EDITED_RATE), redoAction }],
        });
        // Rack B is active and holds the processor at the value the edit expects, so a bound redo would land there.
        setActiveYeastDevice(DEVICE_B);
        const rackABefore = structuredClone(readYeastRack(DEVICE_A));
        const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
        const historyBefore = structuredClone(undoHistoryStore.value);
        const materialized: AppAction[] = [];

        await expect(
            executeAppAction(redoAction, {
                skipUndo: true,
                skipMacroRecording: true,
                observeMaterializedAction: (action) => materialized.push(action),
            })
        ).rejects.toSatisfy(isAppActionConflictError);
        flushAutomergeStorageWrites();

        // Materialization names no device for it: binding is only for a fresh request, never a recorded redo.
        const seen = materialized[0];
        if (seen?.type !== 'setYeastProcessorParam') {
            throw new Error('Expected the redo to reach materialization');
        }
        expect(seen.payload.deviceId).toBeUndefined();
        expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
        expect(undoHistoryStore.value).toEqual(historyBefore);
    });

    it('refuses a legacy inverse naming no device in a project with two Yeast devices although one rack holds its processor', async () => {
        await seedRackBThenActivateA();
        const rackABefore = structuredClone(readYeastRack(DEVICE_A));
        await executeAppAction(setParamOnB('rate_denom', EDITED_RATE));
        flushAutomergeStorageWrites();
        const legacyEntryId = replaceHistoryWithLegacyEntry(
            legacyParamAction(INITIAL_RATE, EDITED_RATE),
            legacyParamAction(EDITED_RATE, INITIAL_RATE)
        );

        await expectLegacyUndoRefused(legacyEntryId);

        expect(rateOnB()).toBe(EDITED_RATE);
        expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
    });

    it('refuses a legacy restore naming no device in a project with two Yeast devices', async () => {
        await seedRackBThenActivateA();
        const removed = processorOnB(PROCESSOR_ID);
        await executeAppAction(removeArpeggiatorOnB(removed));
        flushAutomergeStorageWrites();
        const legacyEntryId = replaceHistoryWithLegacyEntry(legacyRestoreAction(removed), legacyRemoveAction(removed));
        const rackABefore = structuredClone(readYeastRack(DEVICE_A));
        const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
        const slotBefore = yeastSlotSnapshot();

        const result = await undo();
        flushAutomergeStorageWrites();

        expect(yeastSlotSnapshot()).toEqual(slotBefore);
        expect(result.headConsumed).toBe(false);
        expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual([legacyEntryId]);
        expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
    });

    it('leaves a fresh restore naming no device unbound, so it is refused instead of landing on the active rack', async () => {
        await seedRackBThenActivateA();
        setActiveYeastDevice(DEVICE_B);
        const ghost: YeastProcessor = { ...processorOnB(SECOND_PROCESSOR_ID), id: 'ghost-processor' };
        const slotBefore = yeastSlotSnapshot();
        const history = structuredClone(undoHistoryStore.value);
        const materialized: AppAction[] = [];

        await expect(
            executeAppAction(
                {
                    type: 'addYeastProcessor',
                    payload: {
                        processorId: ghost.id,
                        type: 'velocity',
                        name: ghost.name,
                        restore: { processor: ghost, atIndex: 0, grooveAssignments: [] },
                    },
                },
                { observeMaterializedAction: (action) => materialized.push(action) }
            )
        ).rejects.toSatisfy(isAppActionConflictError);
        flushAutomergeStorageWrites();

        const seen = materialized[0];
        if (seen?.type !== 'addYeastProcessor') {
            throw new Error('Expected the add to reach materialization');
        }
        expect(seen.payload.deviceId).toBeUndefined();
        expect(yeastSlotSnapshot()).toEqual(slotBefore);
        expect(readYeastRack(DEVICE_B).processors.map((entry) => entry.id)).not.toContain(ghost.id);
        expect(undoHistoryStore.value).toEqual(history);
    });

    describe('replaying an add that Command holds as a pending redo', () => {
        const REPLAY_OPTIONS = { skipUndo: true, skipMacroRecording: true, replaysRecordedAction: true } as const;

        /** The pending entry of an add that was dispatched on rack B and undone, so its redo adds to rack B again. */
        async function undoneAddOnB(): Promise<ReturnType<typeof futureAdd>> {
            await seedRackBThenActivateA();
            await executeAppAction({
                type: 'addYeastProcessor',
                payload: {
                    processorId: ADDED_PROCESSOR_ID,
                    type: 'transposer',
                    name: 'Transposer',
                    deviceId: DEVICE_B,
                },
            });
            await undo();
            flushAutomergeStorageWrites();
            return futureAdd(0);
        }

        function futureAdd(index: number) {
            const entry = undoHistoryStore.value?.future[index];
            if (entry?.kind !== 'action' || entry.inverseAction?.type !== 'removeYeastProcessor') {
                throw new Error('Expected a pending add whose inverse is a remove');
            }
            return { ...entry, inverseAction: entry.inverseAction, redo: entry.redoAction ?? entry.action };
        }

        function hasAddedOnB(): boolean {
            return readYeastRack(DEVICE_B).processors.some((entry) => entry.id === ADDED_PROCESSOR_ID);
        }

        /** A second pending entry with the same redo arguments as `entry` and inverse and redo objects of its own. */
        function twin(entry: ReturnType<typeof futureAdd>, id: string) {
            return {
                ...entry,
                id,
                inverseAction: structuredClone(entry.inverseAction),
                redoAction: structuredClone(entry.redo),
            };
        }

        it('refuses a copy of the pending redo that carries its entry id but no recorded redo, and keeps the entry', async () => {
            const entry = await undoneAddOnB();
            const future = structuredClone(undoHistoryStore.value?.future);
            const slotBefore = yeastSlotSnapshot();

            await expect(
                executeAppAction(structuredClone(entry.redo), {
                    ...REPLAY_OPTIONS,
                    undoEntryId: entry.id,
                })
            ).rejects.toSatisfy(isAppActionConflictError);
            flushAutomergeStorageWrites();

            expect(hasAddedOnB()).toBe(false);
            expect(yeastSlotSnapshot()).toEqual(slotBefore);
            expect(undoHistoryStore.value?.future).toEqual(future);
        });

        it('replays the pending redo whose own inverse it holds when an earlier entry has the same redo arguments', async () => {
            const decoy = await undoneAddOnB();
            const target = twin(decoy, 'target-entry');
            const history = undoHistoryStore.value;
            if (!history) {
                throw new Error('Expected an undo history');
            }
            undoHistoryStore.set({ ...history, future: [decoy, target] });

            await executeAppAction(target.redoAction, { ...REPLAY_OPTIONS, undoEntryId: target.id });
            flushAutomergeStorageWrites();

            expect(hasAddedOnB()).toBe(true);
            expect(readYeastRack(DEVICE_B).processors.filter((entry) => entry.id === ADDED_PROCESSOR_ID)).toHaveLength(
                1
            );
            expect(undoHistoryStore.value?.future.map((entry) => entry.id)).toEqual([decoy.id, target.id]);
        });

        it('takes only the redone entry off the stack when a later entry has the same redo arguments', async () => {
            const first = await undoneAddOnB();
            const second = twin(first, 'second-entry');
            const history = undoHistoryStore.value;
            if (!history) {
                throw new Error('Expected an undo history');
            }
            undoHistoryStore.set({ ...history, future: [first, second] });

            await redo();
            flushAutomergeStorageWrites();

            expect(hasAddedOnB()).toBe(true);
            expect(undoHistoryStore.value?.future.map((entry) => entry.id)).toEqual([second.id]);
            expect(undoHistoryStore.value?.past.at(-1)?.id).toBe(first.id);
        });

        it('refuses a captured redo once its entry holds another inverse object, although Command still vouches for it', async () => {
            const entry = await undoneAddOnB();
            const action = structuredClone(entry.redo);
            if (action.type !== 'addYeastProcessor') {
                throw new Error('Expected an add as the pending redo');
            }
            const recordedRedo = { inverseAction: entry.inverseAction, isCurrent: () => true };
            const context = { actions: [action], actionIndex: 0, undoEntryId: entry.id, recordedRedo };
            handleAddYeastProcessor.describe(action, { actions: [action], actionIndex: 0, recordedRedo });
            expect(handleAddYeastProcessor.validate?.(action, context)).toBe(true);
            const history = undoHistoryStore.value;
            if (!history) {
                throw new Error('Expected an undo history');
            }
            undoHistoryStore.set({
                ...history,
                future: [{ ...entry, inverseAction: structuredClone(entry.inverseAction) }],
            });
            const slotBefore = yeastSlotSnapshot();

            expect(handleAddYeastProcessor.validate?.(action, context)).toBe(false);
            expect(handleAddYeastProcessor.execute(action, context)).toEqual({ status: 'conflict' });
            expect(hasAddedOnB()).toBe(false);
            expect(yeastSlotSnapshot()).toEqual(slotBefore);
        });
    });

    it('refuses a legacy param edit naming no device once its own rack lost the shared processor to a peer', async () => {
        setActiveYeastDevice(DEVICE_A);
        await addArpeggiator();
        await executeAppAction(setParamOn(DEVICE_A, 'rate_denom', EDITED_RATE));
        setActiveYeastDevice(DEVICE_B);
        await addArpeggiator();
        await executeAppAction(setParamOnB('rate_denom', EDITED_RATE));
        const removedFromA = structuredClone(
            readYeastRack(DEVICE_A).processors.find((entry) => entry.id === PROCESSOR_ID)
        );
        if (!removedFromA) {
            throw new Error('Expected the Arpeggiator on device A');
        }
        // The remove stands in for a peer's stamped remove, which is not on this session's undo stack; the legacy
        // param entry recorded on rack A is the only one left.
        await executeAppAction({
            type: 'removeYeastProcessor',
            payload: {
                processorId: PROCESSOR_ID,
                expectedProcessor: removedFromA,
                expectedIndex: 0,
                deviceId: DEVICE_A,
            },
        });
        flushAutomergeStorageWrites();
        const legacyEntryId = replaceHistoryWithLegacyEntry(
            legacyParamAction(INITIAL_RATE, EDITED_RATE),
            legacyParamAction(EDITED_RATE, INITIAL_RATE)
        );
        expect(rateOn(DEVICE_A)).toBeUndefined();
        expect(rateOnB()).toBe(EDITED_RATE);

        // Rack B holds the id at the edited value, so resolving to it would pass the inverse's guard.
        await expectLegacyUndoRefused(legacyEntryId);

        expect(rateOnB()).toBe(EDITED_RATE);
        expect(readYeastRack(DEVICE_A).processors.some((entry) => entry.id === PROCESSOR_ID)).toBe(false);
    });

    it("refuses a legacy param edit naming no device while the deleted device's stored rack no longer holds the shared processor", async () => {
        setActiveYeastDevice(DEVICE_A);
        await addArpeggiator();
        await executeAppAction(setParamOn(DEVICE_A, 'rate_denom', EDITED_RATE));
        setActiveYeastDevice(DEVICE_B);
        await addArpeggiator();
        await executeAppAction(setParamOnB('rate_denom', EDITED_RATE));
        const removedFromA = structuredClone(
            readYeastRack(DEVICE_A).processors.find((entry) => entry.id === PROCESSOR_ID)
        );
        if (!removedFromA) {
            throw new Error('Expected the Arpeggiator on device A');
        }
        await executeAppAction({
            type: 'removeYeastProcessor',
            payload: {
                processorId: PROCESSOR_ID,
                expectedProcessor: removedFromA,
                expectedIndex: 0,
                deviceId: DEVICE_A,
            },
        });
        flushAutomergeStorageWrites();
        const legacyEntryId = replaceHistoryWithLegacyEntry(
            legacyParamAction(INITIAL_RATE, EDITED_RATE),
            legacyParamAction(EDITED_RATE, INITIAL_RATE)
        );
        // Rack A's track is deleted, so its rack is stored without the processor and rack B is the only project rack.
        deleteYeastDeviceOnTrack(TRACK_A);
        expect(rateOnB()).toBe(EDITED_RATE);
        expect(readYeastRack(DEVICE_A).processors.some((entry) => entry.id === PROCESSOR_ID)).toBe(false);

        // Rack B holds the id at the edited value, so resolving to it would pass the inverse's guard.
        await expectLegacyUndoRefused(legacyEntryId);

        expect(rateOnB()).toBe(EDITED_RATE);
    });

    function deleteYeastDeviceOnTrack(trackId: string): void {
        const current = trackStore.value;
        if (!current) {
            throw new Error('Expected a hydrated track store');
        }
        trackStore.set({ ...current, tracks: current.tracks.filter((track) => track.id !== trackId) });
    }

    /** The stored CRDT slot, which refusals must leave untouched even where the visible racks would hide a write. */
    function yeastSlotSnapshot(): StoredYeastSlot | null {
        return structuredClone(document.yeast ?? null);
    }

    /** One device's rack as the document persists it, which `readYeastRack` does not show while that device is viewed. */
    function storedRackOf(deviceId: string): StoredRack | null {
        return structuredClone(document.yeast?.racks[deviceId] ?? null);
    }

    /** Every stored rack and slot field except one device's rack, for rows where that rack is the only legitimate write. */
    function yeastSlotExcept(slot: StoredYeastSlot | null, deviceId: string): StoredYeastSlot | null {
        if (slot === null) {
            return null;
        }
        const { racks, ...rest } = slot;
        const { [deviceId]: _omitted, ...otherRacks } = racks;
        return { ...rest, racks: otherRacks };
    }

    /** Undo of a legacy entry that must be refused: the entry stays the head, nothing is written, and redo has nothing to replay. */
    async function expectLegacyUndoRefused(legacyEntryId: string): Promise<void> {
        const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
        const slotBefore = yeastSlotSnapshot();
        vi.mocked(notifyUser).mockClear();

        const result = await undo();
        flushAutomergeStorageWrites();

        expect(yeastSlotSnapshot()).toEqual(slotBefore);
        expect(result.headConsumed).toBe(false);
        expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual([legacyEntryId]);
        expect(undoHistoryStore.value?.future).toEqual([]);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Cannot undo'), 'warning');
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);

        await redo();
        flushAutomergeStorageWrites();

        expect(undoHistoryStore.value?.future).toEqual([]);
        expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual([legacyEntryId]);
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
        expect(yeastSlotSnapshot()).toEqual(slotBefore);
    }

    it("refuses a legacy restore naming no device while a deleted Yeast device's rack is still stored", async () => {
        await seedRackBThenActivateA();
        // Rack A shares the processor id, and stays stored after its device is deleted.
        await addArpeggiator();
        flushAutomergeStorageWrites();
        const removed = processorOnB(PROCESSOR_ID);
        await executeAppAction(removeArpeggiatorOnB(removed));
        flushAutomergeStorageWrites();
        const legacyEntryId = replaceHistoryWithLegacyEntry(legacyRestoreAction(removed), legacyRemoveAction(removed));
        deleteYeastDeviceOnTrack(TRACK_A);

        await expectLegacyUndoRefused(legacyEntryId);
        expect(readYeastRack(DEVICE_B).processors.some((entry) => entry.id === PROCESSOR_ID)).toBe(false);
    });

    it("refuses a legacy restore of a processor that only a deleted device's rack held", async () => {
        setActiveYeastDevice(DEVICE_A);
        await addArpeggiator();
        flushAutomergeStorageWrites();
        const removed = structuredClone(readYeastRack(DEVICE_A).processors.find((entry) => entry.id === PROCESSOR_ID));
        if (!removed) {
            throw new Error('Expected the Arpeggiator on device A');
        }
        await executeAppAction({
            type: 'removeYeastProcessor',
            payload: { processorId: PROCESSOR_ID, expectedProcessor: removed, expectedIndex: 0, deviceId: DEVICE_A },
        });
        flushAutomergeStorageWrites();
        const legacyEntryId = replaceHistoryWithLegacyEntry(legacyRestoreAction(removed), legacyRemoveAction(removed));
        // A peer deletes device A, which is not on this session's undo stack; B never held the processor.
        deleteYeastDeviceOnTrack(TRACK_A);

        await expectLegacyUndoRefused(legacyEntryId);
        expect(readYeastRack(DEVICE_B).processors).toEqual([]);
    });

    it("stores a non-active device's rack without the transient chord-memory commands", () => {
        setActiveYeastDevice(DEVICE_A);

        commitYeastDeviceRack(DEVICE_B, [
            {
                id: 'chord-memory-on-b',
                type: 'chordMemory',
                name: 'Chord Memory',
                bypassed: false,
                params: { transpose_mode: 1, learn: 1, clear: 1 },
            },
        ]);
        flushAutomergeStorageWrites();

        const stored = JSON.stringify(document.yeast?.racks[DEVICE_B]);
        expect(stored).toContain('chord-memory-on-b');
        expect(stored).toContain('transpose_mode');
        expect(stored).not.toContain('learn');
        expect(stored).not.toContain('clear');
    });

    async function addNamedArpeggiatorOnPinnedA(): Promise<void> {
        setActiveYeastDevice(DEVICE_A);
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: PROCESSOR_ID, type: 'arpeggiator', name: 'Arpeggiator', deviceId: DEVICE_A },
        });
        flushAutomergeStorageWrites();
    }

    it('refuses a named undo on the pinned device while its track is deleted', async () => {
        await addNamedArpeggiatorOnPinnedA();
        await executeAppAction(setParamOn(DEVICE_A, 'rate_denom', EDITED_RATE));
        flushAutomergeStorageWrites();
        const entry = undoHistoryStore.value?.past.at(-1);
        if (!entry) {
            throw new Error('Expected the edit on top of the undo stack');
        }
        // Only the edit stays, so a refused undo has no older entry to step over to.
        undoHistoryStore.set({ past: [entry], future: [] });
        deleteYeastDeviceOnTrack(TRACK_A);
        const slotBefore = yeastSlotSnapshot();
        vi.mocked(notifyUser).mockClear();

        const result = await undo();
        flushAutomergeStorageWrites();

        expect(yeastSlotSnapshot()).toEqual(slotBefore);
        expect(result.headConsumed).toBe(false);
        expect(undoHistoryStore.value?.past.map((past) => past.id)).toEqual([entry.id]);
        expect(undoHistoryStore.value?.future).toEqual([]);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Cannot undo'), 'warning');
    });

    it('refuses a fresh named param edit on the pinned device while its track is deleted', async () => {
        await addNamedArpeggiatorOnPinnedA();
        deleteYeastDeviceOnTrack(TRACK_A);
        const slotBefore = yeastSlotSnapshot();
        const pastBefore = structuredClone(undoHistoryStore.value?.past);

        await expect(executeAppAction(setParamOn(DEVICE_A, 'rate_denom', EDITED_RATE))).rejects.toThrow(
            'Action conflicts with current project state: setYeastProcessorParam'
        );
        flushAutomergeStorageWrites();

        expect(yeastSlotSnapshot()).toEqual(slotBefore);
        expect(undoHistoryStore.value?.past).toEqual(pastBefore);
    });

    it("refuses a legacy param edit while a deleted device's rack still holds the shared processor", async () => {
        setActiveYeastDevice(DEVICE_A);
        await addArpeggiator();
        setActiveYeastDevice(DEVICE_B);
        await addArpeggiator();
        await executeAppAction(setParamOnB('rate_denom', EDITED_RATE));
        await executeAppAction(setParamOn(DEVICE_A, 'rate_denom', EDITED_RATE));
        flushAutomergeStorageWrites();
        // Both racks hold the processor at the edited value, so a wrong resolution to B would pass its guard.
        const legacyEntryId = replaceHistoryWithLegacyEntry(
            legacyParamAction(INITIAL_RATE, EDITED_RATE),
            legacyParamAction(EDITED_RATE, INITIAL_RATE)
        );
        deleteYeastDeviceOnTrack(TRACK_A);

        await expectLegacyUndoRefused(legacyEntryId);
        expect(rateOnB()).toBe(EDITED_RATE);
    });

    it("steps over a refused legacy undo onto the stamped edit beneath it while a deleted device's rack is still stored", async () => {
        setActiveYeastDevice(DEVICE_A);
        await addArpeggiator();
        setActiveYeastDevice(DEVICE_B);
        await addArpeggiator();
        await executeAppAction(setParamOnB('rate_denom', EDITED_RATE));
        await executeAppAction(setParamOnB('gate', 0.3));
        flushAutomergeStorageWrites();
        const past = undoHistoryStore.value?.past ?? [];
        const stamped = past.at(-2);
        const legacy = past.at(-1);
        if (stamped?.kind !== 'action' || legacy?.kind !== 'action') {
            throw new Error('Expected two action entries on top of the undo stack');
        }
        const legacyGate = (value: number, expectedValue: number): AppAction => ({
            type: 'setYeastProcessorParam',
            payload: { processorId: PROCESSOR_ID, paramId: 'gate', value, expectedValue },
        });
        // Only the stamped edit and a legacy edit naming no device remain, the legacy one on top.
        undoHistoryStore.set({
            past: [stamped, { ...legacy, inverseAction: legacyGate(0, 0.3), redoAction: legacyGate(0.3, 0) }],
            future: [],
        });
        // Rack A shares the processor id and stays stored after its device is deleted.
        deleteYeastDeviceOnTrack(TRACK_A);
        const label = (entry: typeof stamped): string => entry.groupLabel || entry.label || entry.action.type;
        const slotBefore = yeastSlotSnapshot();
        vi.mocked(notifyUser).mockClear();

        const result = await undo();
        flushAutomergeStorageWrites();

        // Only B's stamped rate edit is reverted: the stored rack of the deleted device is untouched.
        expect(yeastSlotExcept(yeastSlotSnapshot(), DEVICE_B)).toEqual(yeastSlotExcept(slotBefore, DEVICE_B));
        expect(result.headConsumed).toBe(false);
        expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual([legacy.id]);
        expect(undoHistoryStore.value?.future.map((entry) => entry.id)).toEqual([stamped.id]);
        expect(rateOnB()).toBe(INITIAL_RATE);
        expect(readYeastRack(DEVICE_B).processors[0]?.params?.gate).toBe(0.3);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Cannot undo'), 'warning');
        expect(notifyUser).toHaveBeenCalledWith(
            `Skipped "${label(legacy)}": project state has changed; undid "${label(stamped)}"`,
            'warning'
        );
    });

    it('replays a legacy param edit naming no device in a project with one Yeast device', async () => {
        trackStore.set({ tracks: [createYeastTrack(TRACK_B, DEVICE_B)], selectedTrackId: TRACK_B, ghostClips: [] });
        setActiveYeastDevice(DEVICE_B);
        await addArpeggiator();
        await executeAppAction(setParamOnB('rate_denom', EDITED_RATE));
        flushAutomergeStorageWrites();
        replaceHistoryWithLegacyEntry(
            legacyParamAction(INITIAL_RATE, EDITED_RATE),
            legacyParamAction(EDITED_RATE, INITIAL_RATE)
        );

        const result = await undo();
        flushAutomergeStorageWrites();
        expect(result.headConsumed).toBe(true);
        expect(rateOnB()).toBe(INITIAL_RATE);

        await redo();
        flushAutomergeStorageWrites();
        expect(rateOnB()).toBe(EDITED_RATE);
    });

    it("replays a legacy param edit onto the one device's rack while a parked legacy rack is stored beside it", async () => {
        trackStore.set({ tracks: [createYeastTrack(TRACK_B, DEVICE_B)], selectedTrackId: TRACK_B, ghostClips: [] });
        setActiveYeastDevice(DEVICE_B);
        await addArpeggiator();
        await executeAppAction(setParamOnB('rate_denom', EDITED_RATE));
        flushAutomergeStorageWrites();
        replaceHistoryWithLegacyEntry(
            legacyParamAction(INITIAL_RATE, EDITED_RATE),
            legacyParamAction(EDITED_RATE, INITIAL_RATE)
        );
        // The device owns a rack of its own and the slot still parks a legacy one: the parked rack is not a deleted
        // device's leftover, so it must not make the legacy edit unprovable.
        const parked = structuredClone(document.yeast?.racks[DEVICE_B]);
        document = change(document, (draft) => {
            const slot = draft.yeast;
            if (slot === undefined) {
                throw new Error('expected a stored Yeast slot before parking a legacy rack');
            }
            slot.racks[LEGACY_SHARED_RACK_DEVICE_ID] = parked;
        });
        yeastStore.hydrate();
        expect(Object.keys(document.yeast?.racks ?? {}).sort()).toEqual(
            [DEVICE_B, LEGACY_SHARED_RACK_DEVICE_ID].sort()
        );

        const result = await undo();
        flushAutomergeStorageWrites();
        expect(result.headConsumed).toBe(true);
        expect(rateOnB()).toBe(INITIAL_RATE);

        await redo();
        flushAutomergeStorageWrites();
        expect(rateOnB()).toBe(EDITED_RATE);
    });

    /** B is the project's only Yeast device holding a legacy edit, while the pin is a device the project lacks. */
    async function seedLegacyEditOnOnlyDeviceWithStalePin(): Promise<string> {
        trackStore.set({ tracks: [createYeastTrack(TRACK_B, DEVICE_B)], selectedTrackId: TRACK_B, ghostClips: [] });
        setActiveYeastDevice(DEVICE_B);
        await addArpeggiator();
        await executeAppAction(setParamOnB('rate_denom', EDITED_RATE));
        flushAutomergeStorageWrites();
        const legacyEntryId = replaceHistoryWithLegacyEntry(
            legacyParamAction(INITIAL_RATE, EDITED_RATE),
            legacyParamAction(EDITED_RATE, INITIAL_RATE)
        );
        setActiveYeastDevice(DEVICE_A);
        return legacyEntryId;
    }

    it('records a revert of a legacy edit with an inverse naming the rack it landed on while the pin is stale', async () => {
        const legacyEntryId = await seedLegacyEditOnOnlyDeviceWithStalePin();

        // The options revertAction dispatches a retained inverse with.
        await executeAppAction(legacyParamAction(INITIAL_RATE, EDITED_RATE), {
            undoEntryId: legacyEntryId,
            replaysRecordedAction: true,
        });
        flushAutomergeStorageWrites();

        expect(rateOnB()).toBe(INITIAL_RATE);
        const revertEntry = undoHistoryStore.value?.past.at(-1);
        expect(revertEntry?.kind === 'action' ? revertEntry.inverseAction : undefined).toEqual({
            type: 'setYeastProcessorParam',
            payload: {
                processorId: PROCESSOR_ID,
                paramId: 'rate_denom',
                value: EDITED_RATE,
                expectedValue: INITIAL_RATE,
                deviceId: DEVICE_B,
            },
        });

        await undo();
        flushAutomergeStorageWrites();
        expect(rateOnB()).toBe(EDITED_RATE);
    });

    it('describes the restore of a processor on a non-active device with a removal inverse naming that device and slot', async () => {
        await seedRackBThenActivateA();
        const removed = processorOnB(PROCESSOR_ID);
        const restore: Extract<AppAction, { type: 'addYeastProcessor' }> = {
            type: 'addYeastProcessor',
            payload: {
                processorId: PROCESSOR_ID,
                type: 'arpeggiator',
                name: removed.name,
                restore: { processor: removed, atIndex: 0, grooveAssignments: [] },
                deviceId: DEVICE_B,
            },
        };

        const described = handleAddYeastProcessor.describe(restore);

        expect(described.inverseAction).toEqual({
            type: 'removeYeastProcessor',
            payload: {
                processorId: PROCESSOR_ID,
                expectedProcessor: removed,
                expectedIndex: 0,
                deviceId: DEVICE_B,
            },
        });
    });

    type LegacyReplayRow = { name: string; action: () => AppAction };

    /** Legacy actions naming no device, as recorded before edits named theirs, on rack B holding the arpeggiator then the velocity processor. */
    const LEGACY_REPLAY_ROWS: LegacyReplayRow[] = [
        {
            name: 'bypass',
            action: () => ({
                type: 'setYeastProcessorBypass',
                payload: { processorId: PROCESSOR_ID, bypassed: true, expectedBypassed: false },
            }),
        },
        {
            name: 'arp pattern',
            action: () => ({
                type: 'setYeastArpPattern',
                payload: { processorId: PROCESSOR_ID, steps: patternWithFirstVelocity(55) },
            }),
        },
        {
            name: 'reorder',
            action: () => ({
                type: 'reorderYeastProcessor',
                payload: { processorId: PROCESSOR_ID, toIndex: 1, expectedOrder: [PROCESSOR_ID, SECOND_PROCESSOR_ID] },
            }),
        },
        {
            name: 'removal',
            action: () => ({
                type: 'removeYeastProcessor',
                payload: {
                    processorId: SECOND_PROCESSOR_ID,
                    expectedProcessor: processorOnB(SECOND_PROCESSOR_ID),
                    expectedIndex: 1,
                },
            }),
        },
    ];

    it.each(LEGACY_REPLAY_ROWS)(
        'records a revert of a legacy $name with an inverse naming the rack it landed on while the pin is stale',
        async ({ action }) => {
            const legacyEntryId = await seedLegacyEditOnOnlyDeviceWithStalePin();
            await executeAppAction({
                type: 'addYeastProcessor',
                payload: { processorId: SECOND_PROCESSOR_ID, type: 'velocity', name: 'Velocity', deviceId: DEVICE_B },
            });
            flushAutomergeStorageWrites();
            const rackBBefore = structuredClone(readYeastRack(DEVICE_B));

            await executeAppAction(action(), { undoEntryId: legacyEntryId, replaysRecordedAction: true });
            flushAutomergeStorageWrites();

            expect(readYeastRack(DEVICE_B)).not.toEqual(rackBBefore);
            expect(boundDevice(lastRecordedEntry().inverseAction)).toBe(DEVICE_B);
        }
    );

    it('describes the inverse of a legacy edit replayed through a batch while the pin is stale', async () => {
        const legacyEntryId = await seedLegacyEditOnOnlyDeviceWithStalePin();

        // Compensation is required, so a replay that describes no inverse is rejected at preflight.
        const result = await executeAppActionBatch([legacyParamAction(INITIAL_RATE, EDITED_RATE)], {
            undoEntryIds: [legacyEntryId],
            requireCompensation: true,
        });
        flushAutomergeStorageWrites();

        expect(result.status).not.toBe('rejected');
        expect(rateOnB()).toBe(INITIAL_RATE);
    });

    it('replays a legacy restore naming no device in a project with one Yeast device', async () => {
        trackStore.set({ tracks: [createYeastTrack(TRACK_B, DEVICE_B)], selectedTrackId: TRACK_B, ghostClips: [] });
        setActiveYeastDevice(DEVICE_B);
        await addArpeggiator();
        flushAutomergeStorageWrites();
        const removed = processorOnB(PROCESSOR_ID);
        await executeAppAction(removeArpeggiatorOnB(removed));
        flushAutomergeStorageWrites();
        replaceHistoryWithLegacyEntry(legacyRestoreAction(removed), legacyRemoveAction(removed));

        const result = await undo();
        flushAutomergeStorageWrites();

        expect(result.headConsumed).toBe(true);
        expect(processorOnB(PROCESSOR_ID)).toEqual(removed);

        await redo();
        flushAutomergeStorageWrites();

        expect(readYeastRack(DEVICE_B).processors.some((entry) => entry.id === PROCESSOR_ID)).toBe(false);
    });

    it('refuses a legacy restore naming no device in a project with no Yeast device and no stored rack', async () => {
        trackStore.set({ tracks: [createYeastTrack(TRACK_B, DEVICE_B)], selectedTrackId: TRACK_B, ghostClips: [] });
        setActiveYeastDevice(DEVICE_B);
        await addArpeggiator();
        flushAutomergeStorageWrites();
        const removed = processorOnB(PROCESSOR_ID);
        await executeAppAction(removeArpeggiatorOnB(removed));
        flushAutomergeStorageWrites();
        const legacyEntryId = replaceHistoryWithLegacyEntry(legacyRestoreAction(removed), legacyRemoveAction(removed));
        // The device is deleted and no rack is stored, so the store's device-less rack is the only candidate.
        document = change(document, (draft) => {
            delete draft.yeast;
        });
        deleteYeastDeviceOnTrack(TRACK_B);
        setActiveYeastDevice(null);
        yeastStore.hydrate();
        const slotBefore = yeastSlotSnapshot();
        expect(slotBefore).toBeNull();

        await expectLegacyUndoRefused(legacyEntryId);

        expect(yeastSlotSnapshot()).toEqual(slotBefore);
    });

    it('refuses a legacy restore naming no device while the only project rack already holds the processor', async () => {
        trackStore.set({ tracks: [createYeastTrack(TRACK_B, DEVICE_B)], selectedTrackId: TRACK_B, ghostClips: [] });
        setActiveYeastDevice(DEVICE_B);
        await addArpeggiator();
        flushAutomergeStorageWrites();
        // The only rack already holds a processor identical to the one the entry would restore, so the replay has
        // nothing to restore and must not be taken for an already-satisfied step.
        const present = processorOnB(PROCESSOR_ID);
        const legacyEntryId = replaceHistoryWithLegacyEntry(legacyRestoreAction(present), legacyRemoveAction(present));

        await expectLegacyUndoRefused(legacyEntryId);

        expect(processorOnB(PROCESSOR_ID)).toEqual(present);
    });

    it('refuses a legacy remove naming no device once the only project rack lost the processor', async () => {
        trackStore.set({ tracks: [createYeastTrack(TRACK_B, DEVICE_B)], selectedTrackId: TRACK_B, ghostClips: [] });
        setActiveYeastDevice(DEVICE_B);
        await addArpeggiator();
        flushAutomergeStorageWrites();
        const removed = processorOnB(PROCESSOR_ID);
        await executeAppAction(removeArpeggiatorOnB(removed));
        flushAutomergeStorageWrites();
        // The entry's inverse removes a processor the only rack no longer holds, which is not a step already done.
        const legacyEntryId = replaceHistoryWithLegacyEntry(legacyRemoveAction(removed), legacyRestoreAction(removed));

        await expectLegacyUndoRefused(legacyEntryId);

        expect(readYeastRack(DEVICE_B).processors.some((entry) => entry.id === PROCESSOR_ID)).toBe(false);
    });

    it("replays a legacy param edit onto the one device's rack while only the parked legacy rack is stored", async () => {
        trackStore.set({ tracks: [createYeastTrack(TRACK_B, DEVICE_B)], selectedTrackId: TRACK_B, ghostClips: [] });
        setActiveYeastDevice(DEVICE_B);
        await addArpeggiator();
        await executeAppAction(setParamOnB('rate_denom', EDITED_RATE));
        flushAutomergeStorageWrites();
        replaceHistoryWithLegacyEntry(
            legacyParamAction(INITIAL_RATE, EDITED_RATE),
            legacyParamAction(EDITED_RATE, INITIAL_RATE)
        );
        // A project saved before racks were device-keyed: the rack is parked and the device has none of its own.
        expect(document.yeast).toBeDefined();
        const storedSlot = document.yeast;
        if (storedSlot === undefined) {
            throw new Error('expected a stored Yeast slot before the legacy rewrite');
        }
        const parked = structuredClone(storedSlot.racks[DEVICE_B]);
        document = change(document, (draft) => {
            const slot = draft.yeast;
            if (slot === undefined) {
                throw new Error('expected a stored Yeast slot inside the legacy rewrite');
            }
            delete slot.racks[DEVICE_B];
            slot.racks[LEGACY_SHARED_RACK_DEVICE_ID] = parked;
        });
        yeastStore.hydrate();
        expect(rateOnB()).toBe(EDITED_RATE);

        const result = await undo();
        flushAutomergeStorageWrites();
        expect(result.headConsumed).toBe(true);
        expect(rateOnB()).toBe(INITIAL_RATE);

        await redo();
        flushAutomergeStorageWrites();
        expect(rateOnB()).toBe(EDITED_RATE);
    });

    it('adopts the parked legacy rack for the first device when an edit names it while another device is active, and undoes and redoes only its stored value', async () => {
        setActiveYeastDevice(DEVICE_A);
        await addArpeggiator();
        flushAutomergeStorageWrites();
        // A project saved before racks were device-keyed: A, first in project order, holds the rack only as the parked one.
        const parked = structuredClone(document.yeast?.racks[DEVICE_A]);
        document = change(document, (draft) => {
            const slot = draft.yeast;
            if (slot === undefined) {
                throw new Error('expected a stored Yeast slot inside the legacy rewrite');
            }
            delete slot.racks[DEVICE_A];
            slot.racks[LEGACY_SHARED_RACK_DEVICE_ID] = parked;
        });
        yeastStore.hydrate();
        setActiveYeastDevice(DEVICE_B);
        expect(Object.keys(document.yeast?.racks ?? {})).toEqual([LEGACY_SHARED_RACK_DEVICE_ID]);
        const storedRate = (): unknown => storedRackOf(DEVICE_A)?.processors[PROCESSOR_ID]?.value.params.rate_denom;

        await executeAppAction(setParamOn(DEVICE_A, 'rate_denom', EDITED_RATE));
        flushAutomergeStorageWrites();

        expect(Object.keys(document.yeast?.racks ?? {})).toEqual([DEVICE_A]);
        expect(storedRate()).toBe(EDITED_RATE);
        expect(storedRackOf(DEVICE_B)).toBeNull();
        expect(readYeastRack(DEVICE_B).processors).toEqual([]);
        expect(getActiveYeastDeviceId()).toBe(DEVICE_B);

        const undone = await undo();
        flushAutomergeStorageWrites();

        expect(undone.headConsumed).toBe(true);
        expect(Object.keys(document.yeast?.racks ?? {})).toEqual([DEVICE_A]);
        expect(storedRate()).toBe(INITIAL_RATE);
        expect(readYeastRack(DEVICE_B).processors).toEqual([]);

        await redo();
        flushAutomergeStorageWrites();

        expect(Object.keys(document.yeast?.racks ?? {})).toEqual([DEVICE_A]);
        expect(storedRate()).toBe(EDITED_RATE);
        expect(readYeastRack(DEVICE_B).processors).toEqual([]);
        expect(getActiveYeastDeviceId()).toBe(DEVICE_B);
    });

    /**
     * B is the project's only Yeast device and stays pinned; its rack is parked under the legacy key as a project saved
     * before racks were device-keyed stores it, and its track is then deleted. Returns the legacy param entry's id.
     */
    async function parkRackThenDeleteOnlyPinnedDevice(): Promise<string> {
        trackStore.set({ tracks: [createYeastTrack(TRACK_B, DEVICE_B)], selectedTrackId: TRACK_B, ghostClips: [] });
        setActiveYeastDevice(DEVICE_B);
        await addArpeggiator();
        await executeAppAction(setParamOnB('rate_denom', EDITED_RATE));
        flushAutomergeStorageWrites();
        const legacyEntryId = replaceHistoryWithLegacyEntry(
            legacyParamAction(INITIAL_RATE, EDITED_RATE),
            legacyParamAction(EDITED_RATE, INITIAL_RATE)
        );
        const storedSlot = document.yeast;
        if (storedSlot === undefined) {
            throw new Error('expected a stored Yeast slot before the legacy rewrite');
        }
        const parked = structuredClone(storedSlot.racks[DEVICE_B]);
        document = change(document, (draft) => {
            const slot = draft.yeast;
            if (slot === undefined) {
                throw new Error('expected a stored Yeast slot inside the legacy rewrite');
            }
            delete slot.racks[DEVICE_B];
            slot.racks[LEGACY_SHARED_RACK_DEVICE_ID] = parked;
        });
        yeastStore.hydrate();
        deleteYeastDeviceOnTrack(TRACK_B);
        expect(Object.keys(document.yeast?.racks ?? {})).toEqual([LEGACY_SHARED_RACK_DEVICE_ID]);
        return legacyEntryId;
    }

    it('refuses a legacy edit naming no device while the only Yeast device is deleted and still pinned over a parked rack', async () => {
        const legacyEntryId = await parkRackThenDeleteOnlyPinnedDevice();

        await expectLegacyUndoRefused(legacyEntryId);

        expect(Object.keys(document.yeast?.racks ?? {})).toEqual([LEGACY_SHARED_RACK_DEVICE_ID]);
    });

    it('rejects a fresh edit naming no device while the only Yeast device is deleted and still pinned over a parked rack', async () => {
        await parkRackThenDeleteOnlyPinnedDevice();
        const slotBefore = yeastSlotSnapshot();
        const pastBefore = structuredClone(undoHistoryStore.value?.past);

        await expect(executeAppAction(unnamedParamAction(EDITED_RATE))).rejects.toThrow(
            'Action conflicts with current project state: setYeastProcessorParam'
        );
        flushAutomergeStorageWrites();

        expect(yeastSlotSnapshot()).toEqual(slotBefore);
        expect(undoHistoryStore.value?.past).toEqual(pastBefore);
    });

    it('stores both named edits to non-active rack B when one batch makes them on different processors', async () => {
        await seedRackBThenActivateA();

        await executeAppActionBatch(
            [
                setParamOnB('rate_denom', EDITED_RATE),
                {
                    type: 'setYeastProcessorBypass',
                    payload: {
                        processorId: SECOND_PROCESSOR_ID,
                        bypassed: true,
                        expectedBypassed: false,
                        deviceId: DEVICE_B,
                    },
                },
            ],
            { source: 'prompt', requireCompensation: true, groupId: 'two-edits-on-b', groupLabel: 'Two edits on B' }
        );
        flushAutomergeStorageWrites();

        const storedB = readStoredProcessors(yeastSlotSnapshot(), DEVICE_B);
        expect(storedB[SECOND_PROCESSOR_ID]?.value.bypassed).toBe(true);
        expect(rateOnB()).toBe(EDITED_RATE);
        expect(processorOnB(SECOND_PROCESSOR_ID).bypassed).toBe(true);
    });

    it('keeps a processor a peer adds to rack B while a batch holds a pending write to rack B across an await', async () => {
        await seedSharedIdRacksThenActivateA();
        const peerProcessorId = 'peer-added-on-b';
        let releaseProjection: () => void = () => undefined;
        const projectionGate = new Promise<void>((resolve) => {
            releaseProjection = resolve;
        });
        vi.mocked(applyYeastRuntimeProjection).mockImplementationOnce(() => projectionGate);

        const batch = executeAppActionBatch(
            [setParamOn(DEVICE_B, 'rate_denom', EDITED_RATE), setParamOn(DEVICE_A, 'rate_denom', 12)],
            { source: 'prompt', requireCompensation: true, groupId: 'peer-merge-batch', groupLabel: 'Peer merge batch' }
        );
        await vi.waitFor(() => expect(applyYeastRuntimeProjection).toHaveBeenCalled());

        // A peer adds a processor to rack B while the batch still awaits the runtime.
        const peerDocument = change(clone(document), (draft) => {
            const rackB = draft.yeast?.racks[DEVICE_B];
            if (rackB === undefined) {
                throw new Error('expected rack B in the stored slot');
            }
            rackB.processors[peerProcessorId] = {
                deleted: false,
                order: 99,
                value: { id: peerProcessorId, type: 'velocity', name: 'Peer', bypassed: false, params: {} },
            };
        });
        document = merge(document, peerDocument);
        yeastStore.hydrate();

        releaseProjection();
        await batch;
        flushAutomergeStorageWrites();

        const storedB = readStoredProcessors(yeastSlotSnapshot(), DEVICE_B);
        expect(Object.keys(storedB)).toContain(peerProcessorId);
        expect(storedB[peerProcessorId]?.deleted).toBe(false);
        expect(rateOnB()).toBe(EDITED_RATE);
        expect(readYeastRack(DEVICE_B).processors.map((entry) => entry.id)).toContain(peerProcessorId);
        expect(rateOn(DEVICE_A)).toBe(12);
    });

    /**
     * Holds a batch writing rack B's arpeggiator (and rack A's) at the runtime await, lets `peerEdit` change rack B's
     * paramless Velocity processor in the stored document, hydrates, then releases the batch and flushes.
     */
    async function runBatchWhilePeerEditsParamlessProcessorOnB(
        peerEdit: (entry: StoredProcessorEntry) => void,
        peerDeviceId: string = DEVICE_B
    ): Promise<void> {
        await seedSharedIdRacksThenActivateA();
        let releaseProjection: () => void = () => undefined;
        const projectionGate = new Promise<void>((resolve) => {
            releaseProjection = resolve;
        });
        vi.mocked(applyYeastRuntimeProjection).mockImplementationOnce(() => projectionGate);

        // The gate holds the first action's runtime call, so the peer-edited rack's write is the pending one.
        const editOnB = setParamOn(DEVICE_B, 'rate_denom', EDITED_RATE);
        const editOnA = setParamOn(DEVICE_A, 'rate_denom', 12);
        const actions = [editOnB, editOnA];
        if (peerDeviceId === DEVICE_A) {
            actions.reverse();
        }
        const batch = executeAppActionBatch(actions, {
            source: 'prompt',
            requireCompensation: true,
            groupId: 'peer-merge-batch',
            groupLabel: 'Peer merge batch',
        });
        await vi.waitFor(() => expect(applyYeastRuntimeProjection).toHaveBeenCalled());

        const peerDocument = change(clone(document), (draft) => {
            const entry = draft.yeast?.racks[peerDeviceId]?.processors[SECOND_PROCESSOR_ID];
            if (entry === undefined) {
                throw new Error('expected the paramless processor on the peer-edited rack');
            }
            peerEdit(entry);
        });
        document = merge(document, peerDocument);
        yeastStore.hydrate();

        releaseProjection();
        await batch;
        flushAutomergeStorageWrites();
    }

    it('keeps a paramless processor a peer removes from rack B while a batch holds a pending write to rack B', async () => {
        await runBatchWhilePeerEditsParamlessProcessorOnB((entry) => {
            entry.deleted = true;
        });

        const storedB = readStoredProcessors(yeastSlotSnapshot(), DEVICE_B);
        expect(storedB[SECOND_PROCESSOR_ID]?.deleted).toBe(true);
        expect(rateOnB()).toBe(EDITED_RATE);
        expect(rateOn(DEVICE_A)).toBe(12);
    });

    it('keeps a bypass a peer sets on a paramless processor of rack B while a batch holds a pending write to rack B', async () => {
        await runBatchWhilePeerEditsParamlessProcessorOnB((entry) => {
            entry.value.bypassed = true;
        });

        const storedB = readStoredProcessors(yeastSlotSnapshot(), DEVICE_B);
        expect(storedB[SECOND_PROCESSOR_ID]?.value.bypassed).toBe(true);
        expect(rateOnB()).toBe(EDITED_RATE);
    });

    it('keeps a paramless processor a peer removes from the reflected rack while a pending edit to it awaits the runtime', async () => {
        await runBatchWhilePeerEditsParamlessProcessorOnB((entry) => {
            entry.deleted = true;
        }, DEVICE_A);

        const storedA = readStoredProcessors(yeastSlotSnapshot(), DEVICE_A);
        expect(storedA[SECOND_PROCESSOR_ID]?.deleted).toBe(true);
        expect(rateOn(DEVICE_A)).toBe(12);
    });

    it('lands a write naming device A in rack A when selection moves to A in the same batch the write runs in', async () => {
        await addArpeggiator();
        flushAutomergeStorageWrites();
        const written: YeastProcessor = { ...processorOnB(PROCESSOR_ID), id: ADDED_PROCESSOR_ID };
        const slotBefore = yeastSlotSnapshot();
        expect(getActiveYeastDeviceId()).toBe(DEVICE_B);

        batchStoreUpdates(() => {
            selectTrack(TRACK_A);
            commitYeastDeviceRack(DEVICE_A, [written]);
        });
        flushAutomergeStorageWrites();

        const slotAfter = yeastSlotSnapshot();
        expect(Object.keys(slotAfter?.racks[DEVICE_A] ? readStoredProcessors(slotAfter, DEVICE_A) : {})).toEqual([
            ADDED_PROCESSOR_ID,
        ]);
        expect(slotAfter?.racks[DEVICE_B]).toEqual(slotBefore?.racks[DEVICE_B]);
        expect(getActiveYeastDeviceId()).toBe(DEVICE_A);
        expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual([ADDED_PROCESSOR_ID]);
    });

    /** A device's stored processors, empty when the slot or that device's rack is absent. */
    function readStoredProcessors(
        slot: StoredYeastSlot | null,
        deviceId: string
    ): Partial<Record<string, StoredProcessorEntry>> {
        return slot?.racks[deviceId]?.processors ?? {};
    }

    /** Shallow narrowing of the preview's untyped root value: only the `racks` record is checked, its entries are not. */
    function isStoredYeastSlot(value: unknown): value is StoredYeastSlot {
        return typeof value === 'object' && value !== null && 'racks' in value;
    }

    describe('inside a command preview', () => {
        function previewRackB(
            preview: ReturnType<typeof createAutomergeStoragePreview>
        ): Partial<Record<string, StoredProcessorEntry>> | undefined {
            const yeast: unknown = preview.getDocument('root')?.yeast;
            return isStoredYeastSlot(yeast) ? readStoredProcessors(yeast, DEVICE_B) : undefined;
        }

        function bypassed(processors: readonly YeastProcessor[], processorId: string): boolean | undefined {
            return processors.find((entry) => entry.id === processorId)?.bypassed;
        }

        it('lands a rack B edit in the preview, reads it back, and leaves the real racks untouched', async () => {
            await seedRackBThenActivateA();
            const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
            const documentBefore = structuredClone(document);
            const preview = createAutomergeStoragePreview(new Map([['root', document]]));
            try {
                const seen = preview.scope(() => {
                    const first = readYeastRack(DEVICE_B).processors.map((entry) =>
                        entry.id === PROCESSOR_ID ? { ...entry, bypassed: true } : entry
                    );
                    writeYeastRackForDevice(DEVICE_B, first);
                    const afterFirst = structuredClone(readYeastRack(DEVICE_B).processors);
                    const second = readYeastRack(DEVICE_B).processors.map((entry) =>
                        entry.id === SECOND_PROCESSOR_ID ? { ...entry, bypassed: true } : entry
                    );
                    writeYeastRackForDevice(DEVICE_B, second);
                    return { afterFirst, afterSecond: structuredClone(readYeastRack(DEVICE_B).processors) };
                });

                expect(bypassed(seen.afterFirst, PROCESSOR_ID)).toBe(true);
                expect(bypassed(seen.afterFirst, SECOND_PROCESSOR_ID)).toBeFalsy();
                expect(bypassed(seen.afterSecond, PROCESSOR_ID)).toBe(true);
                expect(bypassed(seen.afterSecond, SECOND_PROCESSOR_ID)).toBe(true);
                const previewRack = previewRackB(preview);
                expect(previewRack?.[PROCESSOR_ID]?.value.bypassed).toBe(true);
                expect(previewRack?.[SECOND_PROCESSOR_ID]?.value.bypassed).toBe(true);
                expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
                expect(document).toEqual(documentBefore);
            } finally {
                preview.release();
            }

            flushAutomergeStorageWrites();
            expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
            expect(document).toEqual(documentBefore);
        });
    });

    it('drops a rack B write from every read once its transaction rolls back', async () => {
        await seedRackBThenActivateA();
        const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
        const bypassedProcessors = rackBBefore.processors.map((entry) => ({ ...entry, bypassed: true }));

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(DEVICE_B, bypassedProcessors);
            return structuredClone(readYeastRack(DEVICE_B));
        });
        if (transaction.status !== 'returned') {
            throw transaction.error;
        }
        expect(transaction.value.processors.map((entry) => entry.bypassed)).toEqual([true, true]);

        transaction.abort();
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
        flushAutomergeStorageWrites();
        expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
    });

    it('lists the rack of a device never decoded while a transaction holds its write, and drops it on rollback', () => {
        const written: YeastProcessor = {
            id: 'filter-on-b',
            type: 'filter',
            name: 'Filter',
            bypassed: false,
            params: { gate: 0.8 },
        };
        const listedDeviceIds = () => readAllYeastRackEntries().map((entry) => entry.deviceId);
        expect(listedDeviceIds()).toEqual([]);

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(DEVICE_B, [written]);
            return listedDeviceIds();
        });
        if (transaction.status !== 'returned') {
            throw transaction.error;
        }
        expect(transaction.value).toEqual([DEVICE_B]);

        transaction.abort();
        expect(listedDeviceIds()).toEqual([]);
        flushAutomergeStorageWrites();
        expect(listedDeviceIds()).toEqual([]);
        expect(document.yeast).toBeUndefined();
    });

    it('lists the adopted parked rack once while a transaction holds a write to the adopting device, and once after commit or rollback', async () => {
        // A project saved before racks were device-keyed: device A, the first, has none of its own and B is viewed.
        setActiveYeastDevice(DEVICE_A);
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: SECOND_PROCESSOR_ID, type: 'velocity', name: 'Velocity', deviceId: DEVICE_A },
        });
        flushAutomergeStorageWrites();
        const storedSlot = document.yeast;
        if (storedSlot === undefined) {
            throw new Error('expected a stored Yeast slot before the legacy rewrite');
        }
        const parked = structuredClone(storedSlot.racks[DEVICE_A]);
        document = change(document, (draft) => {
            const slot = draft.yeast;
            if (slot === undefined) {
                throw new Error('expected a stored Yeast slot inside the legacy rewrite');
            }
            delete slot.racks[DEVICE_A];
            slot.racks[LEGACY_SHARED_RACK_DEVICE_ID] = parked;
        });
        setActiveYeastDevice(DEVICE_B);
        yeastStore.hydrate();
        const written: YeastProcessor = {
            id: 'filter-on-a',
            type: 'filter',
            name: 'Filter',
            bypassed: false,
            params: { gate: 0.8 },
        };
        const listed = () =>
            readAllYeastRackEntries().map((entry) => ({
                deviceId: entry.deviceId,
                ids: entry.state.processors.map((p) => p.id),
            }));
        expect(listed()).toEqual([{ deviceId: DEVICE_A, ids: [SECOND_PROCESSOR_ID] }]);

        const rolledBack = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(DEVICE_A, [written]);
            return listed();
        });
        if (rolledBack.status !== 'returned') {
            throw rolledBack.error;
        }
        expect(rolledBack.value).toEqual([{ deviceId: DEVICE_A, ids: [written.id] }]);
        rolledBack.abort();
        expect(listed()).toEqual([{ deviceId: DEVICE_A, ids: [SECOND_PROCESSOR_ID] }]);

        const committed = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(DEVICE_A, [written]);
        });
        if (committed.status !== 'returned') {
            throw committed.error;
        }
        committed.commit();
        flushAutomergeStorageWrites();
        expect(listed()).toEqual([{ deviceId: DEVICE_A, ids: [written.id] }]);
    });

    describe('whether an edit naming non-active rack B changes anything', () => {
        /** Rack B holds the seeded rate, bypass flag and pattern; rack A, active, holds a different one of each. */
        async function seedRackAWithOtherValues(): Promise<void> {
            await seedSharedIdRacksThenActivateA();
            await executeAppAction(setParamOn(DEVICE_A, 'rate_denom', EDITED_RATE));
            await executeAppAction(bypassArpeggiatorOn(DEVICE_A));
            flushAutomergeStorageWrites();
            expect(rateOn(DEVICE_A)).toBe(EDITED_RATE);
            expect(rateOnB()).toBe(INITIAL_RATE);
        }

        it('reports a parameter edit as a no-op only when rack B already holds the value', async () => {
            await seedRackAWithOtherValues();

            expect(
                handleSetYeastProcessorParam.isNoop?.({
                    type: 'setYeastProcessorParam',
                    payload: {
                        processorId: PROCESSOR_ID,
                        paramId: 'rate_denom',
                        value: INITIAL_RATE,
                        deviceId: DEVICE_B,
                    },
                })
            ).toBe(true);
            expect(
                handleSetYeastProcessorParam.isNoop?.({
                    type: 'setYeastProcessorParam',
                    payload: {
                        processorId: PROCESSOR_ID,
                        paramId: 'rate_denom',
                        value: EDITED_RATE,
                        deviceId: DEVICE_B,
                    },
                })
            ).toBe(false);
        });

        it('judges a parameter edit naming no device on the strict rule unless told the dispatch is fresh', async () => {
            await seedRackAWithOtherValues();
            // Active rack A already holds the value; with two project racks the recorded rule resolves no rack.
            const unnamed = unnamedParamAction(EDITED_RATE);
            if (unnamed.type !== 'setYeastProcessorParam') {
                throw new Error('Expected a parameter edit');
            }

            expect(handleSetYeastProcessorParam.isNoop?.(unnamed)).toBe(false);
            expect(handleSetYeastProcessorParam.isNoop?.(unnamed, { replaysRecordedHistory: true })).toBe(false);
            expect(handleSetYeastProcessorParam.isNoop?.(unnamed, {})).toBe(true);
        });

        it('reports a bypass edit as a no-op only when rack B already holds the flag', async () => {
            await seedRackAWithOtherValues();

            expect(
                handleSetYeastProcessorBypass.isNoop?.({
                    type: 'setYeastProcessorBypass',
                    payload: {
                        processorId: PROCESSOR_ID,
                        bypassed: false,
                        expectedBypassed: false,
                        deviceId: DEVICE_B,
                    },
                })
            ).toBe(true);
            expect(
                handleSetYeastProcessorBypass.isNoop?.({
                    type: 'setYeastProcessorBypass',
                    payload: { processorId: PROCESSOR_ID, bypassed: true, expectedBypassed: false, deviceId: DEVICE_B },
                })
            ).toBe(false);
        });

        it('reports an arp pattern edit as a no-op only when rack B already holds the pattern', async () => {
            await seedRackAWithOtherValues();

            expect(
                handleSetYeastArpPattern.isNoop?.({
                    type: 'setYeastArpPattern',
                    payload: { processorId: PROCESSOR_ID, steps: patternWithFirstVelocity(99), deviceId: DEVICE_B },
                })
            ).toBe(true);
            expect(
                handleSetYeastArpPattern.isNoop?.({
                    type: 'setYeastArpPattern',
                    payload: { processorId: PROCESSOR_ID, steps: patternWithFirstVelocity(77), deviceId: DEVICE_B },
                })
            ).toBe(false);
        });

        it('reports a restore as a no-op only when rack B already holds that processor', async () => {
            await seedRackAWithOtherValues();
            const live = processorOnB(PROCESSOR_ID);
            const restoreOf = (processor: YeastProcessor) =>
                ({
                    type: 'addYeastProcessor',
                    payload: {
                        processorId: PROCESSOR_ID,
                        type: 'arpeggiator',
                        name: processor.name,
                        restore: { processor, atIndex: 0, grooveAssignments: [] },
                        deviceId: DEVICE_B,
                    },
                }) as const;

            expect(handleAddYeastProcessor.isNoop?.(restoreOf(live))).toBe(true);
            expect(handleAddYeastProcessor.isNoop?.(restoreOf({ ...live, bypassed: true }))).toBe(false);
        });
    });

    describe('redoing an add whose recorded remove names another rack', () => {
        type InverseRow = { name: string; retarget: (payload: RemovePayload) => RemovePayload };
        type RemovePayload = Extract<AppAction, { type: 'removeYeastProcessor' }>['payload'];

        const INVERSE_ROWS: InverseRow[] = [
            { name: 'the other device', retarget: (payload) => ({ ...payload, deviceId: DEVICE_A }) },
            {
                name: 'no device',
                retarget: (payload) => {
                    const { deviceId: _omitted, ...unnamed } = payload;
                    return unnamed;
                },
            },
        ];

        it.each(INVERSE_ROWS)(
            'refuses the redo naming rack B, keeps its entry and writes neither rack when the remove names $name',
            async ({ retarget }) => {
                await seedRackBThenActivateA();
                await executeAppAction({
                    type: 'addYeastProcessor',
                    payload: {
                        processorId: ADDED_PROCESSOR_ID,
                        type: 'transposer',
                        name: 'Transposer',
                        deviceId: DEVICE_B,
                    },
                });
                await undo();
                flushAutomergeStorageWrites();
                const history = undoHistoryStore.value;
                const entry = history?.future[0];
                if (!history || entry?.kind !== 'action' || entry.inverseAction?.type !== 'removeYeastProcessor') {
                    throw new Error('Expected the undone add on the redo stack with its remove inverse');
                }
                const retargeted = {
                    ...entry,
                    inverseAction: { ...entry.inverseAction, payload: retarget(entry.inverseAction.payload) },
                };
                undoHistoryStore.set({ ...history, future: [retargeted] });
                const slotBefore = yeastSlotSnapshot();
                const rackABefore = structuredClone(readYeastRack(DEVICE_A));
                const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
                vi.mocked(notifyUser).mockClear();

                await redo();
                flushAutomergeStorageWrites();

                expect(yeastSlotSnapshot()).toEqual(slotBefore);
                expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
                expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
                expect(undoHistoryStore.value?.future).toEqual([retargeted]);
                expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Cannot redo'), 'warning');
            }
        );
    });
});
