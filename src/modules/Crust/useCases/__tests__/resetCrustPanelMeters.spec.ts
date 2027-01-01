import { describe, it, expect, beforeEach, vi } from 'vitest';

import {
    crustMeterStore,
    crustStore,
    getCrustMeters,
    getCrustState,
    INITIAL_METERS,
    setCrustParam,
    updateCrustMeters,
} from '../../stores/crustStore';
import { resetCrustPanelMeters } from '../resetCrustPanelMeters';

const mocks = vi.hoisted(() => ({
    updateDeviceParam: vi.fn(),
    resolveEligibleDeviceWriteTarget: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: mocks.updateDeviceParam,
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    resolveEligibleDeviceWriteTarget: mocks.resolveEligibleDeviceWriteTarget,
}));

describe('resetCrustPanelMeters', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.resolveEligibleDeviceWriteTarget.mockReturnValue({
            status: 'eligible',
            trackId: 'track-1',
            deviceId: 'd1',
        });
        crustStore.set({});
        crustMeterStore.set({});
        setCrustParam('d1', 'name', 'Edited patch');
        setCrustParam('d1', 'gain', 7);
        setCrustParam('d1', 'uiLevel', 3);
        updateCrustMeters('d1', {
            grDb: -8,
            inputDb: -12,
            outputDb: -2,
            lufsIntegrated: -9,
            lufsShortTerm: -7,
            lufsMomentary: -6,
            lra: 11,
            truepeakMax: -0.2,
            truepeakExceeded: true,
        });
    });

    it('should reset every meter field for the addressed device while preserving its patch', () => {
        resetCrustPanelMeters('d1');

        expect(getCrustMeters('d1')).toEqual(INITIAL_METERS);
        expect(getCrustState('d1').patch.name).toBe('Edited patch');
        expect(getCrustState('d1').patch.gain).toBe(7);
        expect(getCrustState('d1').patch.uiLevel).toBe(3);
        expect(mocks.updateDeviceParam).toHaveBeenCalledExactlyOnceWith('track-1', 'd1', 'resetLoudness', 1);
    });

    it('preserves another device’s meter history', () => {
        updateCrustMeters('d2', { lufsIntegrated: -14, lra: 4, truepeakMax: -2 });
        const other = getCrustMeters('d2');

        resetCrustPanelMeters('d1');

        expect(getCrustMeters('d2')).toEqual(other);
    });

    it('does not send a runtime reset for an ineligible device', () => {
        mocks.resolveEligibleDeviceWriteTarget.mockReturnValue({ status: 'missing' });

        resetCrustPanelMeters('d1');

        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('should not throw when Crust state is unavailable', () => {
        crustMeterStore.set(null);

        expect(() => resetCrustPanelMeters('d1')).not.toThrow();
    });
});
