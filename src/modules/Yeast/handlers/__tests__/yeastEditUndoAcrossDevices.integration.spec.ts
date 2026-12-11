import { change, from, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    executeAppAction,
    executeAppActionBatch,
    redo,
    registerProductionCommandHandlers,
    undo,
} from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { applyYeastRuntimeProjection, setYeastRuntimeProjection } from '../../engine/yeastRuntime';
import { createDefaultPattern, defaultStep } from '../../models/ArpPattern';
import {
    getActiveYeastDeviceId,
    readYeastRack,
    setActiveYeastDevice,
    writeYeastRackForDevice,
    yeastStore,
} from '../../stores/yeastStore';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

vi.mock('../../engine/yeastRuntime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../engine/yeastRuntime')>()),
    setYeastRuntimeProjection: vi.fn(),
    applyYeastRuntimeProjection: vi.fn(async () => {}),
    getYeastRuntimeStatus: () => 'ready',
    getYeastRuntimeError: () => undefined,
}));

type RootDocument = { yeast?: unknown };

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
        payload: { processorId: PROCESSOR_ID, steps: patternWithFirstVelocity(99) },
    });
    await executeAppAction({
        type: 'addYeastProcessor',
        payload: { processorId: SECOND_PROCESSOR_ID, type: 'velocity', name: 'Velocity' },
    });
    flushAutomergeStorageWrites();
    setActiveYeastDevice(DEVICE_A);
}

function setParamOnB(paramId: string, value: number): AppAction {
    return {
        type: 'setYeastProcessorParam',
        payload: { processorId: PROCESSOR_ID, paramId, value, deviceId: DEVICE_B },
    };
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
            payload: { processorId: 'transposer-on-b', type: 'transposer', name: 'Transposer', deviceId: DEVICE_B },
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
                document = change(document, (draft) => changeFn(draft as unknown as Record<string, unknown>));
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
                payload: { processorId: PROCESSOR_ID, paramId: 'rate_denom', value: EDITED_RATE },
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

    it.each(RACK_EDIT_ROWS)(
        '$name edits, undoes and redoes rack B while rack A stays active and untouched',
        async ({ action }) => {
            await seedRackBThenActivateA();
            const rackABefore = structuredClone(readYeastRack(DEVICE_A));
            const rackBBefore = structuredClone(readYeastRack(DEVICE_B));
            vi.mocked(setYeastRuntimeProjection).mockClear();
            vi.mocked(applyYeastRuntimeProjection).mockClear();

            await executeAppAction(action());
            flushAutomergeStorageWrites();
            const rackBEdited = structuredClone(readYeastRack(DEVICE_B));
            expect(rackBEdited).not.toEqual(rackBBefore);
            expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);

            await undo();
            flushAutomergeStorageWrites();
            expect(readYeastRack(DEVICE_B)).toEqual(rackBBefore);
            expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);
            expect(undoHistoryStore.value?.future).toHaveLength(1);

            await redo();
            flushAutomergeStorageWrites();
            expect(readYeastRack(DEVICE_B)).toEqual(rackBEdited);
            expect(readYeastRack(DEVICE_A)).toEqual(rackABefore);

            // The edits never moved the active rack or played rack B through the runtime.
            expect(getActiveYeastDeviceId()).toBe(DEVICE_A);
            expect(yeastStore.value?.processors).toEqual(rackABefore.processors);
            expect(setYeastRuntimeProjection).not.toHaveBeenCalled();
            expect(applyYeastRuntimeProjection).not.toHaveBeenCalled();
        }
    );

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

    it('replays a legacy inverse that names no device on the active rack', async () => {
        setActiveYeastDevice(DEVICE_A);
        await addArpeggiator();
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { processorId: PROCESSOR_ID, paramId: 'rate_denom', value: EDITED_RATE },
        });
        setActiveYeastDevice(DEVICE_B);
        await addArpeggiator();
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { processorId: PROCESSOR_ID, paramId: 'rate_denom', value: EDITED_RATE },
        });
        flushAutomergeStorageWrites();
        // History recorded before inverses carried a device: rack B's edit with an unstamped inverse.
        const history = undoHistoryStore.value;
        const entry = history?.past.at(-1);
        if (!history || entry?.kind !== 'action') {
            throw new Error('Expected the rack B edit on top of the undo stack');
        }
        const legacyEntry = {
            ...entry,
            inverseAction: {
                type: 'setYeastProcessorParam' as const,
                payload: {
                    processorId: PROCESSOR_ID,
                    paramId: 'rate_denom',
                    value: INITIAL_RATE,
                    expectedValue: EDITED_RATE,
                },
            },
            redoAction: {
                type: 'setYeastProcessorParam' as const,
                payload: {
                    processorId: PROCESSOR_ID,
                    paramId: 'rate_denom',
                    value: EDITED_RATE,
                    expectedValue: INITIAL_RATE,
                },
            },
        };
        undoHistoryStore.set({ ...history, past: [...history.past.slice(0, -1), legacyEntry] });

        setActiveYeastDevice(DEVICE_A);
        await undo();
        flushAutomergeStorageWrites();

        expect(rateOn(DEVICE_A)).toBe(INITIAL_RATE);
        expect(rateOn(DEVICE_B)).toBe(EDITED_RATE);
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
});
