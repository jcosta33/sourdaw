import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { resolveEligibleDeviceWriteTarget as resolveRealTarget, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { applyFermenterRuntimeParam } from '../applyFermenterRuntimeParam';
import { setFermenterDependencies, type FermenterDependencies } from '../fermenterDependencies';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const clampDeviceParameterValue = vi.fn<FermenterDependencies['clampDeviceParameterValue']>();
const updateDeviceParam = vi.fn<FermenterDependencies['updateDeviceParam']>();
const resolveEligibleDeviceWriteTarget = vi.fn<FermenterDependencies['resolveEligibleDeviceWriteTarget']>();

describe('applyFermenterRuntimeParam', () => {
    const previousTracks = trackStore.value;
    beforeEach(() => {
        vi.clearAllMocks();
        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: 'track-1', name: 'Track', kind: 'midi', withoutDefaultDevice: true }),
                    devices: [
                        {
                            id: 'fermenter-1',
                            type: 'fermenter',
                            name: 'Fermenter',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                },
            ],
            selectedTrackId: 'track-1',
        });
        clampDeviceParameterValue.mockReturnValue(20_000);
        resolveEligibleDeviceWriteTarget.mockReturnValue({
            status: 'eligible',
            trackId: 'track-1',
            deviceId: 'fermenter-1',
        });
        setFermenterDependencies({
            clampDeviceParameterValue,
            updateDeviceParam,
            getAllTracks: () => [],
            resolveEligibleDeviceWriteTarget,
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        trackStore.set(previousTracks);
    });

    it('maps and clamps a known parameter before updating only the engine runtime', () => {
        expect(resolveRealTarget('fermenter-1').status).toBe('eligible');
        const publish = vi.spyOn(trackStore, 'set');
        applyFermenterRuntimeParam({
            deviceId: 'fermenter-1',
            paramId: 'filterCutoff',
            value: 99_999,
        });

        expect(clampDeviceParameterValue).toHaveBeenCalledWith({
            deviceType: 'fermenter',
            paramId: 'filterCutoff',
            value: 99_999,
        });
        expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'fermenter-1', 'cutoff', 20_000);
        expect(publish).not.toHaveBeenCalled();
    });

    it('warns and skips an unknown parameter', () => {
        applyFermenterRuntimeParam({ deviceId: 'fermenter-1', paramId: '__unknown__', value: 1 });

        expect(logger.warn).toHaveBeenCalledWith('[Fermenter] Ignored unknown runtime param: __unknown__');
        expect(resolveEligibleDeviceWriteTarget).not.toHaveBeenCalled();
        expect(updateDeviceParam).not.toHaveBeenCalled();
    });

    it('skips a device that is not an eligible runtime target', () => {
        const publish = vi.spyOn(trackStore, 'set');
        resolveEligibleDeviceWriteTarget.mockReturnValue({ status: 'ineligible' });

        applyFermenterRuntimeParam({ deviceId: 'fermenter-1', paramId: 'filterCutoff', value: 440 });

        expect(clampDeviceParameterValue).not.toHaveBeenCalled();
        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
    });
});
