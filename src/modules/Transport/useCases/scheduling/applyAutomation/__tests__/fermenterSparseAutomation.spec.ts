import { describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';

import { deviceAcceptsAutomationParameter } from '../deviceAcceptsAutomationParameter';

registerDeviceEnginePorts();

describe('Fermenter sparse automation admission', () => {
    it('admits a declared panel default without materializing it in the project', () => {
        const device = { type: 'fermenter', parameterValues: {} };
        expect(deviceAcceptsAutomationParameter(device, 'eqLowFreq')).toBe(true);
        expect(device.parameterValues).toEqual({});
        expect(deviceAcceptsAutomationParameter(device, 'unknown')).toBe(false);
        expect(deviceAcceptsAutomationParameter(device, 'macro0')).toBe(false);
    });

    it('preserves other devices’ stored-key gate and refuses unknown snapshots', () => {
        expect(deviceAcceptsAutomationParameter({ type: 'gluten', parameterValues: {} }, 'amount')).toBe(false);
        expect(
            deviceAcceptsAutomationParameter(
                { type: 'fermenter', parameterValues: {}, deviceState: { version: 99, data: {} } },
                'eqLowFreq'
            )
        ).toBe(false);
    });
});
