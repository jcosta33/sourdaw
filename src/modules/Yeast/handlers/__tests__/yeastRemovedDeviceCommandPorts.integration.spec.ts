import { change, from, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerCommandPorts } from '#/app/registerCommandPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getDeviceContractVersionForCommand } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    commandDeviceVersionsPort,
    executeAppAction,
    executeAppActionBatch,
    isAppActionConflictError,
    redo,
    registerProductionCommandHandlers,
    undo,
} from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { readYeastRack, setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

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

const DEVICE_A = 'removed-device-a';
const DEVICE_B = 'removed-device-b';
const TRACK_A = 'removed-track-a';
const TRACK_B = 'removed-track-b';
const PROCESSOR_A = 'arp-on-a';
const PROCESSOR_B = 'arp-on-b';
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

function rateOf(deviceId: string, processorId: string): number | undefined {
    return readYeastRack(deviceId).processors.find((entry) => entry.id === processorId)?.params?.rate_denom;
}

function setRate(deviceId: string, processorId: string, value: number): AppAction {
    return { type: 'setYeastProcessorParam', payload: { processorId, paramId: 'rate_denom', value, deviceId } };
}

async function addArpeggiatorOn(deviceId: string, processorId: string): Promise<void> {
    await executeAppAction({
        type: 'addYeastProcessor',
        payload: { processorId, type: 'arpeggiator', name: 'Arpeggiator', deviceId },
    });
}

function removeTrackFromStore(trackId: string): void {
    const current = trackStore.value;
    if (!current) {
        throw new Error('Expected a hydrated track store');
    }
    trackStore.set({ ...current, tracks: current.tracks.filter((track) => track.id !== trackId) });
}

/**
 * Registers the same device type and version resolvers production does, in place of the neutral fill that
 * resolves every id: a named rack edit whose device left the project must reach its handler's own refusal.
 */
describe('a Yeast rack edit naming a device whose track was removed, with the production device resolvers', () => {
    let document: Doc<{ yeast?: unknown }>;

    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        registerCommandPorts();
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

    /** Rack A and rack B each hold an arpeggiator; B's edit is the older entry and A's the newer one. */
    async function seedTwoEditedRacks(): Promise<void> {
        setActiveYeastDevice(DEVICE_A);
        await addArpeggiatorOn(DEVICE_A, PROCESSOR_A);
        await addArpeggiatorOn(DEVICE_B, PROCESSOR_B);
        await executeAppAction(setRate(DEVICE_B, PROCESSOR_B, EDITED_RATE));
        await executeAppAction(setRate(DEVICE_A, PROCESSOR_A, EDITED_RATE));
        flushAutomergeStorageWrites();
    }

    it('captures the yeast contract version of a present device that is not the active one', async () => {
        await seedTwoEditedRacks();
        const version = getDeviceContractVersionForCommand('yeast');

        expect(version).toBeDefined();
        expect(
            commandDeviceVersionsPort.capture({
                argumentsValue: { processorId: PROCESSOR_B, paramId: 'rate_denom', value: 1, deviceId: DEVICE_B },
                operation: 'setYeastProcessorParam',
            })
        ).toEqual({ yeast: version });
    });

    it('refuses a fresh named edit as a conflict instead of failing its version capture', async () => {
        await seedTwoEditedRacks();
        removeTrackFromStore(TRACK_A);
        const rackBefore = structuredClone(readYeastRack(DEVICE_A));
        const history = structuredClone(undoHistoryStore.value);

        await expect(executeAppAction(setRate(DEVICE_A, PROCESSOR_A, INITIAL_RATE))).rejects.toSatisfy(
            isAppActionConflictError
        );
        flushAutomergeStorageWrites();

        expect(readYeastRack(DEVICE_A)).toEqual(rackBefore);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it('refuses the undo of an edit on the removed device and steps over onto the older entry', async () => {
        await seedTwoEditedRacks();
        const past = undoHistoryStore.value?.past ?? [];
        const older = past.at(-2);
        const newer = past.at(-1);
        if (older?.kind !== 'action' || newer?.kind !== 'action') {
            throw new Error('Expected two action entries on top of the undo stack');
        }
        undoHistoryStore.set({ past: [older, newer], future: [] });
        removeTrackFromStore(TRACK_A);
        vi.mocked(notifyUser).mockClear();

        const result = await undo();
        flushAutomergeStorageWrites();

        expect(result.headConsumed).toBe(false);
        expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual([newer.id]);
        expect(undoHistoryStore.value?.future.map((entry) => entry.id)).toEqual([older.id]);
        expect(rateOf(DEVICE_B, PROCESSOR_B)).toBe(INITIAL_RATE);
        expect(rateOf(DEVICE_A, PROCESSOR_A)).toBe(EDITED_RATE);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Cannot undo'), 'warning');
    });

    it('refuses the redo of an edit on the removed device and steps over onto the older entry', async () => {
        await seedTwoEditedRacks();
        await undo();
        await undo();
        flushAutomergeStorageWrites();
        const future = undoHistoryStore.value?.future ?? [];
        const first = future.at(0);
        const second = future.at(1);
        if (first?.kind !== 'action' || second?.kind !== 'action') {
            throw new Error('Expected both undone edits on the redo stack');
        }
        // The edit on rack A is the head of the redo stack, with the edit on rack B behind it.
        const onA = first.action.type === 'setYeastProcessorParam' && first.action.payload.deviceId === DEVICE_A;
        const [headEntry, behindEntry] = onA ? [first, second] : [second, first];
        undoHistoryStore.set({ past: [], future: [headEntry, behindEntry] });
        removeTrackFromStore(TRACK_A);
        vi.mocked(notifyUser).mockClear();

        await redo();
        flushAutomergeStorageWrites();

        expect(undoHistoryStore.value?.future.map((entry) => entry.id)).toEqual([headEntry.id]);
        expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual([behindEntry.id]);
        expect(rateOf(DEVICE_B, PROCESSOR_B)).toBe(EDITED_RATE);
        expect(rateOf(DEVICE_A, PROCESSOR_A)).toBe(INITIAL_RATE);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Cannot redo'), 'warning');
    });

    describe('the type a rack action gives the device it names', () => {
        const SYNTH_DEVICE = 'synth-device';

        function captureRackActionNaming(deviceId: string): Readonly<Record<string, string>> {
            return commandDeviceVersionsPort.capture({
                argumentsValue: { processorId: PROCESSOR_A, paramId: 'rate_denom', value: 1, deviceId },
                operation: 'setYeastProcessorParam',
            });
        }

        it('keeps the type of a device a non-Yeast track holds over the type the operation implies', () => {
            const current = trackStore.value;
            if (!current) {
                throw new Error('Expected a hydrated track store');
            }
            const synthTrack = createTrack({
                id: 'synth-track',
                initialAlternativeId: 'synth-track-alt',
                initialDeviceId: SYNTH_DEVICE,
                kind: 'midi',
                name: 'Keys',
            });
            trackStore.set({ ...current, tracks: [...current.tracks, synthTrack] });
            const synthVersion = getDeviceContractVersionForCommand('builtin-synth');

            expect(synthVersion).toBeDefined();
            expect(captureRackActionNaming(SYNTH_DEVICE)).toEqual({ 'builtin-synth': synthVersion });
        });

        it('resolves a device no track holds as a yeast device', () => {
            removeTrackFromStore(TRACK_A);

            expect(captureRackActionNaming(DEVICE_A)).toEqual({ yeast: getDeviceContractVersionForCommand('yeast') });
        });
    });

    /** One grouped batch editing rack B and then rack A, as a prompt or macro would record it. */
    async function dispatchGroupedEditOnBothRacks(): Promise<void> {
        setActiveYeastDevice(DEVICE_A);
        await addArpeggiatorOn(DEVICE_A, PROCESSOR_A);
        await addArpeggiatorOn(DEVICE_B, PROCESSOR_B);
        const result = await executeAppActionBatch(
            [setRate(DEVICE_B, PROCESSOR_B, EDITED_RATE), setRate(DEVICE_A, PROCESSOR_A, EDITED_RATE)],
            { source: 'prompt', groupId: 'grouped-rack-edit', groupLabel: 'Grouped rack edit' }
        );
        flushAutomergeStorageWrites();
        expect(result.status).toBe('committed');
    }

    it('refuses the undo of a group naming the removed device, writes neither rack and keeps its entries', async () => {
        await dispatchGroupedEditOnBothRacks();
        const history = structuredClone(undoHistoryStore.value);
        expect(history?.past.filter((entry) => entry.groupId === 'grouped-rack-edit')).toHaveLength(2);
        removeTrackFromStore(TRACK_A);
        vi.mocked(notifyUser).mockClear();

        const result = await undo();
        flushAutomergeStorageWrites();

        expect(result.headConsumed).toBe(false);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Cannot undo'), 'warning');
        expect(rateOf(DEVICE_B, PROCESSOR_B)).toBe(EDITED_RATE);
        expect(rateOf(DEVICE_A, PROCESSOR_A)).toBe(EDITED_RATE);
        expect(undoHistoryStore.value?.past).toEqual(history?.past);
        expect(undoHistoryStore.value?.future).toEqual([]);
    });

    it('refuses the redo of a group naming the removed device, writes neither rack and keeps its entries', async () => {
        await dispatchGroupedEditOnBothRacks();
        await undo();
        flushAutomergeStorageWrites();
        const history = structuredClone(undoHistoryStore.value);
        expect(history?.future.filter((entry) => entry.groupId === 'grouped-rack-edit')).toHaveLength(2);
        removeTrackFromStore(TRACK_A);
        vi.mocked(notifyUser).mockClear();

        await redo();
        flushAutomergeStorageWrites();

        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Cannot redo'), 'warning');
        expect(rateOf(DEVICE_B, PROCESSOR_B)).toBe(INITIAL_RATE);
        expect(rateOf(DEVICE_A, PROCESSOR_A)).toBe(INITIAL_RATE);
        expect(undoHistoryStore.value?.future).toEqual(history?.future);
    });
});
