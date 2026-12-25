import { describe, expect, it } from 'vitest';

import { type Track } from '#/modules/Arrangement/stores';
import {
    clampDeviceParameterValue,
    createTrack,
    isDeviceParameterAutomatable,
    quantiseDeviceParameterValue,
} from '#/modules/Arrangement/useCases';

import { nativeBuiltinAutomation } from '../nativeBuiltinAutomation';

function makeDutchOvenTrack(parameterValues: Record<string, number>): Track {
    return {
        ...createTrack({ id: 'space-bus', name: 'Space Bus', kind: 'bus' }),
        devices: [
            {
                id: 'dutch-oven-1',
                name: 'Proof Chamber',
                type: 'dutch-oven',
                bypassed: false,
                parameterValues,
            },
        ],
    };
}

describe('nativeBuiltinAutomation decay_eq_2 admission', () => {
    const source = {
        isAutomatable: isDeviceParameterAutomatable,
        clampValue: clampDeviceParameterValue,
        quantiseValue: quantiseDeviceParameterValue,
    };

    it('refuses decay_eq_2 when omitted from parameterValues and admits it once initialized', () => {
        const missing = nativeBuiltinAutomation({
            source,
            stripTracks: [makeDutchOvenTrack({ mix: 1 })],
        });
        expect(
            missing.law?.acceptsAutomation({
                deviceId: 'dutch-oven-1',
                deviceType: 'dutch-oven',
                parameterId: 'decay_eq_2',
            })
        ).toBe(false);

        const initialized = nativeBuiltinAutomation({
            source,
            stripTracks: [makeDutchOvenTrack({ mix: 1, decay_eq_2: 1 })],
        });
        expect(
            initialized.law?.acceptsAutomation({
                deviceId: 'dutch-oven-1',
                deviceType: 'dutch-oven',
                parameterId: 'decay_eq_2',
            })
        ).toBe(true);
        const addressed = initialized.addressNatively({
            target: {
                kind: 'device-parameter',
                trackId: 'space-bus',
                deviceId: 'dutch-oven-1',
                parameterId: 'decay_eq_2',
            },
            points: [],
        });
        expect(addressed.target).toMatchObject({ parameterId: 'decay_eq_2' });
    });
});
