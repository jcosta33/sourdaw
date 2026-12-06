import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { clampDeviceParamWrite, trackStore, type Device, type Track } from '#/modules/Arrangement/stores';

import { audioEngine } from '../../../repositories/createWebAudioEngine';
import { deviceParameterRuntimeWriteContexts } from '../../../stores/deviceParameterRuntimeWriteOwners';
import { isDeviceCarriedByNativeSession } from '../../livePlayback/isDeviceCarriedByNativeSession';
import { sendNativeDeviceParameters } from '../../livePlayback/sendNativeDeviceParameters';
import { updateWebDeviceParam } from '../updateWebDeviceParam';

registerDeviceEnginePorts();

vi.mock('../../../repositories/createWebAudioEngine', () => ({
    audioEngine: {
        updateDeviceParam: vi.fn(),
    },
}));

vi.mock('../../livePlayback/isDeviceCarriedByNativeSession', () => ({
    isDeviceCarriedByNativeSession: vi.fn(() => true),
}));

vi.mock('../../livePlayback/sendNativeDeviceParameters', () => ({
    sendNativeDeviceParameters: vi.fn(async () => true),
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const mod = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        ...mod,
        clampDeviceParamWrite: vi.fn(({ value }: { value: number }) => value),
    };
});

function projectHolding(device: Device): void {
    trackStore.set({
        tracks: [{ id: 't1', name: 'Lead', devices: [device] } as unknown as Track],
        selectedTrackId: null,
        ghostClips: [],
    });
}

describe('updateWebDeviceParam', () => {
    beforeEach(() => {
        vi.mocked(audioEngine.updateDeviceParam).mockReset();
        vi.mocked(sendNativeDeviceParameters).mockClear();
        vi.mocked(isDeviceCarriedByNativeSession).mockReset();
        vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);
        vi.mocked(clampDeviceParamWrite).mockReset();
        vi.mocked(clampDeviceParamWrite).mockImplementation(({ value }) => value);
        projectHolding({
            id: 'd-grinder',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: {},
        });
    });

    afterEach(() => {
        trackStore.set(null);
    });

    it('clamps, forwards runtimeOwner, and writes only Web Audio without invoking native parameter delivery', () => {
        vi.mocked(clampDeviceParamWrite).mockReturnValue(2);
        const runtimeOwner = Symbol('web-only-owner');
        let observedOwner: symbol | undefined;
        vi.mocked(audioEngine.updateDeviceParam).mockImplementationOnce(() => {
            observedOwner = deviceParameterRuntimeWriteContexts.at(-1)?.owner;
        });

        updateWebDeviceParam({
            trackId: 't1',
            deviceId: 'd-grinder',
            paramId: 'neuralModelSlot',
            value: 9,
            runtimeOwner,
        });

        expect(clampDeviceParamWrite).toHaveBeenCalledExactlyOnceWith({
            deviceId: 'd-grinder',
            paramId: 'neuralModelSlot',
            value: 9,
        });
        expect(observedOwner).toBe(runtimeOwner);
        expect(deviceParameterRuntimeWriteContexts).toEqual([]);
        expect(audioEngine.updateDeviceParam).toHaveBeenCalledExactlyOnceWith('t1', 'd-grinder', 'neuralModelSlot', 2);
        expect(sendNativeDeviceParameters).not.toHaveBeenCalled();
    });
});
