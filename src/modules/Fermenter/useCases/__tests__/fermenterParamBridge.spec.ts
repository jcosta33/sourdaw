import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { clampDeviceParameterValue } from '#/modules/Arrangement/useCases';

import { setFermenterDependencies } from '../fermenterDependencies';
import { loadFermenterPatchWithAudio } from '../fermenterParamBridge/loadFermenterPatchWithAudio';
import { setFermenterParamWithAudio } from '../fermenterParamBridge/setFermenterParamWithAudio';

describe('fermenterParamBridge', () => {
    const getAllTracks = vi.fn(() => []);
    const updateDeviceParam = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
        getAllTracks.mockReturnValue([]);
        setFermenterDependencies({
            clampDeviceParameterValue,
            getAllTracks,
            resolveEligibleDeviceWriteTarget: () => ({ status: 'missing' }),
            updateDeviceParam: updateDeviceParam as never,
        });
    });

    afterEach(() => vi.restoreAllMocks());

    it('setFermenterParamWithAudio does not touch the engine when the device is unknown', () => {
        const publish = vi.spyOn(trackStore, 'set');
        setFermenterParamWithAudio('missing-device', 'oscLevel', 0.5);

        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
    });

    it('loadFermenterPatchWithAudio does not touch the engine when the device is unknown', () => {
        const publish = vi.spyOn(trackStore, 'set');
        expect(loadFermenterPatchWithAudio('missing-device', { inputGain: 1 } as never)).toBe(false);

        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
    });
});
