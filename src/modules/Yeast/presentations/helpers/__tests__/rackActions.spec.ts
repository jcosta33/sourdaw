import { change, from, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { setActiveYeastDevice, yeastStore } from '../../../stores/yeastStore';
import { commitYeastDeviceRack } from '../../../useCases/commitYeastDeviceRack';
import {
    dispatchAddYeastProcessor,
    dispatchRemoveYeastProcessor,
    dispatchReorderYeastProcessor,
    dispatchSetYeastProcessorBypass,
} from '../rackActions';

const dispatch = vi.hoisted(() => vi.fn());

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: dispatch,
}));

const DEVICE_A = 'rack-actions-device-a';
const DEVICE_B = 'rack-actions-device-b';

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

function processor(id: string): Parameters<typeof commitYeastDeviceRack>[1][number] {
    return { id, type: 'velocity', name: 'Velocity', bypassed: false, params: {} };
}

describe('the rack gestures name the device whose rack is on screen', () => {
    let document: Doc<{ yeast?: unknown }>;

    beforeEach(() => {
        dispatch.mockReset();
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
            tracks: [createYeastTrack('track-a', DEVICE_A), createYeastTrack('track-b', DEVICE_B)],
            selectedTrackId: 'track-b',
            ghostClips: [],
        });
        yeastStore.hydrate();
        setActiveYeastDevice(DEVICE_B);
        commitYeastDeviceRack(DEVICE_A, [processor('on-a')]);
        commitYeastDeviceRack(DEVICE_B, [processor('on-b'), processor('second-on-b')]);
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    function sentAction(): { type: string; payload: { deviceId?: string; processorId?: string } } {
        expect(dispatch).toHaveBeenCalledTimes(1);
        return dispatch.mock.calls[0]?.[0];
    }

    it('names the device in a bypass', () => {
        dispatchSetYeastProcessorBypass('on-b');

        expect(sentAction()).toMatchObject({ type: 'setYeastProcessorBypass', payload: { deviceId: DEVICE_B } });
    });

    it('names the device in a removal', () => {
        dispatchRemoveYeastProcessor('on-b');

        expect(sentAction()).toMatchObject({ type: 'removeYeastProcessor', payload: { deviceId: DEVICE_B } });
    });

    it('names the device in a reorder', () => {
        dispatchReorderYeastProcessor('on-b', 1);

        expect(sentAction()).toMatchObject({ type: 'reorderYeastProcessor', payload: { deviceId: DEVICE_B } });
    });

    it('names the device in an add', () => {
        dispatchAddYeastProcessor('velocity');

        expect(sentAction()).toMatchObject({ type: 'addYeastProcessor', payload: { deviceId: DEVICE_B } });
    });
});
