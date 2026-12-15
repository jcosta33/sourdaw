import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { updateDeviceParam } from '#/modules/AudioEngine/useCases';

import { bridges } from '../helpers';
import { setProofAbCompare } from '../setProofAbCompare';

vi.mock('#/modules/Arrangement/stores', () => ({
    resolveEligibleDeviceWriteTarget: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    updateDeviceParam: vi.fn(),
    updateDevicePatch: vi.fn(),
}));

describe('setProofAbCompare', () => {
    beforeEach(() => {
        bridges.clear();
        vi.clearAllMocks();
        vi.mocked(resolveEligibleDeviceWriteTarget).mockImplementation((deviceId) => ({
            status: 'eligible',
            trackId: 'track-1',
            deviceId,
        }));
    });

    it.each([
        [true, 1],
        [false, 0],
    ] as const)('sends bypass %s as %s without a registered bridge', (bypassed, value) => {
        setProofAbCompare('dev-1', bypassed);
        expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'dev-1', 'ab_bypass', value);
    });

    it.each(['missing', 'ineligible'] as const)('refuses a %s owner', (status) => {
        vi.mocked(resolveEligibleDeviceWriteTarget).mockReturnValue({ status });
        setProofAbCompare('dev-1', true);
        expect(updateDeviceParam).not.toHaveBeenCalled();
    });
});
