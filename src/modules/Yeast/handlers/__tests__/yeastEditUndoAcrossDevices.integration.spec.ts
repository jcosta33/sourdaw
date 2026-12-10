import { change, from, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, registerProductionCommandHandlers, undo } from '#/modules/Command/useCases';

import { readYeastRack, setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';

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

function rateOnB(): number | undefined {
    return readYeastRack(DEVICE_B).processors.find((entry) => entry.id === PROCESSOR_ID)?.params?.rate_denom;
}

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
});
