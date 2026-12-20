import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    isAppActionCommittedError,
    redo,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { createTrack, type Track } from '../../../models/Track';
import { trackStore } from '../../../stores/trackStore';
import { setArrangementEventBus } from '../../../useCases';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { handleSetDeviceParameter } from '../handleSetDeviceParameter';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

registerDeviceEnginePorts();

/**
 * A recipe step that sets Steep Mono Bass on a widener a saved project holds writes to a key the
 * document never stored. These rows drive the real handlers against a real document and read the
 * document itself: the switch must land as an explicit 1, and Undo must put the record back exactly,
 * the key absent rather than an explicit 0 (ADR 0067, symmetric with ADR 0064's Auto Makeup).
 */

const TRACK_ID = 'wide-track';
const DEVICE_ID = 'widener-1';
const STORED_RECORD = { 'width-amount': 1.2, 'width-mid': 0, 'width-side': 0, 'width-mono-bass': 150 };
const SWITCH = 'width-mono-bass-steep';

type RootDocument = { tracks?: { tracks: Track[] } };

function documentRecord(): Record<string, number> | undefined {
    return getCrdtDoc<RootDocument>('root')?.tracks?.tracks[0]?.devices.find((device) => device.id === DEVICE_ID)
        ?.parameterValues;
}

function projectedRecord(): Record<string, number> | undefined {
    return trackStore.value?.tracks[0]?.devices.find((device) => device.id === DEVICE_ID)?.parameterValues;
}

function setParameter(paramId: string, value: number) {
    return { type: 'setDeviceParameter' as const, payload: { deviceId: DEVICE_ID, paramId, value } };
}

async function commit(action: Parameters<typeof executeAppAction>[0]): Promise<void> {
    try {
        await executeAppAction(action);
    } catch (error) {
        if (!isAppActionCommittedError(error)) {
            throw error;
        }
    }
}

beforeEach(() => {
    fillActionDispatchRegisteredPorts();
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('Widener steep switch undo');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    setArrangementEventBus({ emit: () => Promise.resolve() });
    clearUndoHistory();
    const track = createTrack({ id: TRACK_ID, name: 'Wide', kind: 'bus' });
    trackStore.set({
        tracks: [
            {
                ...track,
                devices: [
                    {
                        id: DEVICE_ID,
                        name: 'Widener',
                        type: 'builtin-stereo-widener',
                        bypassed: false,
                        // A copy the store may write to, so the expected record stays untouched.
                        parameterValues: structuredClone(STORED_RECORD),
                    },
                ],
            },
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
    // Read the stored record back through the projection, as opening a saved project does.
    trackStore.hydrate();
});

afterEach(() => {
    clearUndoHistory();
    clearHandlerRegistry();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
});

describe('a batch that turns Steep Mono Bass on for a saved widener', () => {
    it('starts from a record without the key that the projection reads as off', () => {
        expect(documentRecord()).toEqual(STORED_RECORD);
        expect(projectedRecord()?.[SWITCH]).toBe(0);
    });

    it('lists the change, naming the parameter and the legacy reading it starts from', () => {
        const description = handleSetDeviceParameter.describe(setParameter(SWITCH, 1));

        expect(description.label).toContain('parameter "Steep Mono Bass"');
        expect(description.label).toContain('from 0 to 1');
    });

    it('describes the undo as a write back to the legacy reading and the redo as the switch on', () => {
        const description = handleSetDeviceParameter.describe(setParameter(SWITCH, 1));

        expect(description.inverseAction).toMatchObject({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: SWITCH, value: 0, expectedValue: 1 },
        });
        expect(description.redoAction).toMatchObject({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: SWITCH, value: 1 },
        });
    });

    it('stores the switch as an explicit 1 and the retune beside it', async () => {
        await executeAppActionBatch([setParameter(SWITCH, 1), setParameter('width-amount', 1.3)], {
            groupId: 'apply-wide-recipe',
            groupLabel: 'Apply wide recipe',
        });

        expect(documentRecord()).toEqual({ ...STORED_RECORD, 'width-amount': 1.3, [SWITCH]: 1 });
        expect(projectedRecord()?.[SWITCH]).toBe(1);
    });

    it('undoes the group back to the original record, the key absent and not an explicit 0', async () => {
        await executeAppActionBatch([setParameter(SWITCH, 1), setParameter('width-amount', 1.3)], {
            groupId: 'apply-wide-recipe',
            groupLabel: 'Apply wide recipe',
        });

        await undo();

        expect(vi.mocked(notifyUser).mock.calls).toEqual([]);
        // One Undo takes the whole group: both writes leave the past together.
        expect({ past: undoStore.value?.past.length, future: undoStore.value?.future.length }).toEqual({
            past: 0,
            future: 2,
        });
        expect(documentRecord()).toEqual(STORED_RECORD);
        expect(Object.hasOwn(documentRecord() ?? {}, SWITCH)).toBe(false);
        expect(projectedRecord()?.[SWITCH]).toBe(0);
    });

    it('redoes the group, applying the switch again', async () => {
        await executeAppActionBatch([setParameter(SWITCH, 1), setParameter('width-amount', 1.3)], {
            groupId: 'apply-wide-recipe',
            groupLabel: 'Apply wide recipe',
        });
        await undo();

        await redo();

        expect(documentRecord()).toEqual({ ...STORED_RECORD, 'width-amount': 1.3, [SWITCH]: 1 });
    });

    it('leaves an unrelated edit of a saved widener from writing the key into its record', async () => {
        await commit(setParameter('width-amount', 1.4));

        expect(documentRecord()).toEqual({ ...STORED_RECORD, 'width-amount': 1.4 });
        expect(Object.hasOwn(documentRecord() ?? {}, SWITCH)).toBe(false);
    });
});
