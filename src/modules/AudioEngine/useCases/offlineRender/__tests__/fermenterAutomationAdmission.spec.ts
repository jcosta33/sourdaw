import { describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createTrack, isDeviceParameterAutomatable } from '#/modules/Arrangement/useCases';

import { nativeBuiltinAutomation } from '../../livePlayback/nativeBuiltinAutomation';
import { createOfflineDeviceAutomationLaw } from '../createOfflineDeviceAutomationLaw';

registerDeviceEnginePorts();

describe('Fermenter automation admission', () => {
    it('admits panel defaults through native and offline laws while rejecting unknown and invalid state', () => {
        const track = {
            ...createTrack({ id: 'track', name: 'Synth', kind: 'midi' }),
            devices: [
                { id: 'sparse', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                {
                    id: 'invalid',
                    name: 'Invalid',
                    type: 'fermenter',
                    bypassed: false,
                    parameterValues: {},
                    deviceState: { version: 99, data: {} },
                },
                { id: 'other', name: 'Gluten', type: 'gluten', bypassed: false, parameterValues: {} },
            ],
        };
        const parameterLaw = {
            isAutomatable: isDeviceParameterAutomatable,
            clampValue: ({ value }: { value: number }) => value,
            quantiseValue: ({ value }: { value: number }) => value,
        };
        const offline = createOfflineDeviceAutomationLaw(track.devices, parameterLaw);
        const native = nativeBuiltinAutomation({ source: parameterLaw, stripTracks: [track] }).law;
        for (const law of [offline, native]) {
            expect(law?.acceptsAutomation({ deviceId: 'sparse', deviceType: 'fermenter', parameterId: 'eqLowFreq' })).toBe(true);
            expect(law?.acceptsAutomation({ deviceId: 'sparse', deviceType: 'fermenter', parameterId: 'macro0' })).toBe(false);
            expect(law?.acceptsAutomation({ deviceId: 'sparse', deviceType: 'fermenter', parameterId: 'unknown' })).toBe(false);
            expect(law?.acceptsAutomation({ deviceId: 'invalid', deviceType: 'fermenter', parameterId: 'eqLowFreq' })).toBe(false);
            expect(law?.acceptsAutomation({ deviceId: 'other', deviceType: 'gluten', parameterId: 'amount' })).toBe(false);
        }
        expect(track.devices[0]?.parameterValues).toEqual({});
    });
});
