import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { type DeviceWriteTargetResolution } from '#/modules/Arrangement/stores';

import { type CrustPatch } from '../../../models/CrustPatch';
import { crustMeterStore, crustStore, getCrustState } from '../../../stores/crustStore';
import { crustParameterPersistencePort } from '../../crustParameterPersistencePort';
import { paramBatcher } from '../helpers';
import { setCrustParamWithAudio } from '../setCrustParamWithAudio';

const TRACK_ID = 'track-1';
const DEVICE_ID = 'device-1';

const mocks = vi.hoisted(() => ({
    updateDeviceParam: vi.fn(),
    persistDeviceParam: vi.fn(),
    resolveEligibleDeviceWriteTarget: vi.fn<(deviceId: string) => DeviceWriteTargetResolution>(() => ({
        status: 'eligible' as const,
        trackId: 'track-1',
        deviceId: 'device-1',
    })),
    trackStore: {
        value: { tracks: [{ id: 'track-1', devices: [{ id: 'device-1', type: 'crust' }] }] },
        subscribe: vi.fn(() => () => undefined),
    },
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    updateDeviceParam: mocks.updateDeviceParam,
}));

vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: mocks.trackStore,
    resolveEligibleDeviceWriteTarget: mocks.resolveEligibleDeviceWriteTarget,
}));

vi.mock('../commitCrustChoice', () => ({
    commitCrustChoice: vi.fn(),
}));

describe('setCrustParamWithAudio style → algorithm store sync', () => {
    beforeEach(() => {
        crustParameterPersistencePort.configure(mocks.persistDeviceParam);
        vi.clearAllMocks();
        mocks.resolveEligibleDeviceWriteTarget.mockReturnValue({
            status: 'eligible',
            trackId: TRACK_ID,
            deviceId: DEVICE_ID,
        });
        crustStore.set({});
        crustMeterStore.set({});
        paramBatcher.cancelAll();
    });

    afterEach(() => {
        paramBatcher.cancelAll();
        crustStore.set({});
        crustMeterStore.set({});
    });

    it('should skip both store writes for an unknown style', () => {
        const corruptStyle = 'brutal' as CrustPatch['style'];

        setCrustParamWithAudio(DEVICE_ID, 'style', corruptStyle);

        expect(getCrustState(DEVICE_ID).patch.style).toBe('transparent');
        expect(getCrustState(DEVICE_ID).patch.algorithm).toBe('transparent');
        expect(paramBatcher.pendingSize).toBe(0);
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
        expect(mocks.persistDeviceParam).not.toHaveBeenCalled();
    });
});
