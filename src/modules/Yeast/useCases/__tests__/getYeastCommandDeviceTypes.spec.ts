import { describe, expect, it } from 'vitest';

import { getYeastCommandDeviceTypes } from '../getYeastCommandDeviceTypes';

const RACK_OPERATIONS = [
    'addYeastProcessor',
    'removeYeastProcessor',
    'reorderYeastProcessor',
    'setYeastArpPattern',
    'setYeastProcessorBypass',
    'setYeastProcessorParam',
];

describe('getYeastCommandDeviceTypes', () => {
    it.each(RACK_OPERATIONS)('resolves the device a %s names as a yeast device', (operation) => {
        expect(
            getYeastCommandDeviceTypes({
                argumentsValue: { processorId: 'processor-1', deviceId: 'device-1' },
                deviceIds: ['device-1'],
                operation,
            })
        ).toEqual({ 'device-1': 'yeast' });
    });

    it('resolves nothing for another operation naming a device', () => {
        expect(
            getYeastCommandDeviceTypes({
                argumentsValue: { deviceId: 'device-1' },
                deviceIds: ['device-1'],
                operation: 'setDeviceParameter',
            })
        ).toEqual({});
    });

    it('resolves nothing for a rack action naming no device', () => {
        expect(
            getYeastCommandDeviceTypes({
                argumentsValue: { processorId: 'processor-1' },
                deviceIds: [],
                operation: 'setYeastProcessorParam',
            })
        ).toEqual({});
    });

    it('resolves nothing for an id the command did not collect as a device id', () => {
        expect(
            getYeastCommandDeviceTypes({
                argumentsValue: { deviceId: 'device-1' },
                deviceIds: ['another-device'],
                operation: 'setYeastProcessorParam',
            })
        ).toEqual({});
    });
});
