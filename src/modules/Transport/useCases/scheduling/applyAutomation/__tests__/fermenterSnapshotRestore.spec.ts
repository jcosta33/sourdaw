import { describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { readFermenterEngineParameterValues } from '#/modules/Fermenter/useCases';

import { deviceRuntimeParameterWriters } from '../deviceRuntimeParameterWriters';
import { restoreAutomationBaseValue } from '../restoreAutomationBaseValue';

registerDeviceEnginePorts();

describe('Fermenter snapshot automation restore', () => {
    it('delivers the snapshot base without changing the sparse project', () => {
        const patch = {
            ...readFermenterEngineParameterValues({}),
            version: 1,
            name: 'Init',
            macros: Array(8).fill(0.5),
            eqLowFreq: 280,
        };
        const device = {
            id: 'ferm',
            name: 'Fermenter',
            type: 'fermenter',
            bypassed: false,
            parameterValues: {},
            deviceState: { version: 1, data: { patch } },
        };
        const track = { ...createTrack({ id: 'track', name: 'Synth', kind: 'midi' }), devices: [device] };
        const write = vi.fn();
        const writer = vi.spyOn(deviceRuntimeParameterWriters, 'read').mockReturnValue({
            write,
            engineParameterName: (id) => id,
        });
        const original = trackStore.value;
        try {
            setTrackStoreState({ ...defaultTrackState, tracks: [track] });
            restoreAutomationBaseValue({
                lane: { trackId: 'track', parameterId: 'ferm:eqLowFreq' },
                track,
                landTime: 0,
            });
            expect(write).toHaveBeenCalledWith({ deviceId: 'ferm', paramId: 'eqLowFreq', value: 280 });
            expect(device.parameterValues).toEqual({});
            write.mockClear();
            const invalid = { ...device, deviceState: { version: 99, data: {} } };
            const invalidTrack = { ...track, devices: [invalid] };
            setTrackStoreState({ ...defaultTrackState, tracks: [invalidTrack] });
            restoreAutomationBaseValue({
                lane: { trackId: 'track', parameterId: 'ferm:eqLowFreq' },
                track: invalidTrack,
                landTime: 0,
            });
            expect(write).not.toHaveBeenCalled();
        } finally {
            writer.mockRestore();
            if (original) {
                setTrackStoreState(original);
            }
        }
    });
});
