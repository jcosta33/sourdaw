import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { type DeviceWriteTargetResolution } from '#/modules/Arrangement/stores';

import { type CrustPatch } from '../../../models/CrustPatch';
import { crustMeterStore, crustStore, getCrustState, setCrustParam } from '../../../stores/crustStore';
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

describe('setCrustParamWithAudio style → algorithm store sync', () => {
    let rafQueue: Array<FrameRequestCallback>;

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
        rafQueue = [];
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => {
            rafQueue.push(callback);
            return rafQueue.length;
        });
        vi.stubGlobal('cancelAnimationFrame', (id: number): void => {
            rafQueue[id - 1] = () => {};
        });
    });

    afterEach(() => {
        paramBatcher.cancelAll();
        crustStore.set({});
        crustMeterStore.set({});
        vi.unstubAllGlobals();
    });

    function runPendingRaf(): void {
        const queued = rafQueue;
        rafQueue = [];
        for (const callback of queued) {
            callback(0);
        }
    }

    it.each([
        ['transparent', 'transparent', 0, 0],
        ['punchy', 'punchy', 1, 1],
        ['loud', 'wall', 2, 7],
    ] as const)(
        'should map style %s to store algorithm %s and persist style then algorithm from one flush',
        (style, algorithm, styleIndex, algorithmIndex) => {
            setCrustParam(DEVICE_ID, 'algorithm', 'aggressive');
            expect(getCrustState(DEVICE_ID).patch.algorithm).toBe('aggressive');

            setCrustParamWithAudio(DEVICE_ID, 'style', style);

            expect(getCrustState(DEVICE_ID).patch.style).toBe(style);
            expect(getCrustState(DEVICE_ID).patch.algorithm).toBe(algorithm);
            expect(paramBatcher.pendingSize).toBe(1);

            // nothing is persisted before the flush, so the record's first insertion is decided by the flush order, not by a synchronous write.
            expect(mocks.persistDeviceParam).not.toHaveBeenCalled();

            runPendingRaf();

            expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
            expect(mocks.updateDeviceParam).toHaveBeenCalledWith(TRACK_ID, DEVICE_ID, 'style', styleIndex);
            expect(mocks.updateDeviceParam).not.toHaveBeenCalledWith(
                TRACK_ID,
                DEVICE_ID,
                'algorithm',
                expect.any(Number)
            );
            expect(mocks.persistDeviceParam.mock.calls).toEqual([
                [DEVICE_ID, 'style', styleIndex],
                [DEVICE_ID, 'algorithm', algorithmIndex],
            ]);
        }
    );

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
