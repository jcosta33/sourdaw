import { afterEach, describe, expect, it } from 'vitest';

import { setDeviceStateFactories } from '../../device/deviceCreationState';
import { getDeviceContractVersionForCommand } from '../../getDeviceContractVersionForCommand';
import { matchesMaterializedPresetDevices } from '../matchesMaterializedPresetDevices';
import { materializePresetDevices } from '../materializePresetDevices';
import { SIDEBAR_INSTRUMENT_PRESETS } from '../sidebarInstrumentPresets';

describe('sidebarInstrumentPresets', () => {
    afterEach(() => setDeviceStateFactories({}));

    it('checks authored Toaster state on creation and retains historical snapshots on replay', () => {
        const initialState = { version: 1, data: { kit: { pads: [{ engineParams: { resonator_tuning: 1 } }] } } };
        const olderState = { version: 1, data: { kit: { pads: [{ tune: -5, engineParams: { feedback: 0.2 } }] } } };
        setDeviceStateFactories({ toaster: () => initialState });
        const preset = SIDEBAR_INSTRUMENT_PRESETS.find(({ id }) => id === 'toaster-default');
        if (!preset) {
            throw new Error('Toaster is missing from the sidebar preset catalog');
        }
        const device = materializePresetDevices(preset)?.[0];
        if (!device) {
            throw new Error('The Toaster preset did not materialize a device');
        }
        expect(device.deviceState).toEqual(initialState);
        expect(matchesMaterializedPresetDevices(preset, [device])).toBe(true);
        for (const deviceState of [undefined, olderState]) {
            const captured = { ...device, deviceState };
            expect(matchesMaterializedPresetDevices(preset, [captured])).toBe(false);
            expect(matchesMaterializedPresetDevices(preset, [captured], true)).toBe(true);
        }
        expect(matchesMaterializedPresetDevices(preset, [{ ...device, bypassed: true }], true)).toBe(false);
    });

    it('materializes the shipped Sampler preset as the versioned Crumbs device', () => {
        const preset = SIDEBAR_INSTRUMENT_PRESETS.find(({ id }) => id === 'sampler-default');
        const device = preset ? materializePresetDevices(preset)?.[0] : undefined;

        expect({
            deviceType: device?.type,
            contractVersion: device ? getDeviceContractVersionForCommand(device.type) : undefined,
        }).toEqual({
            deviceType: 'builtin-crumbs',
            contractVersion: expect.stringMatching(/^descriptor-v1:[0-9a-f]{8}$/),
        });
    });
});
