import { describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { engineParameterAdmissionRegistry } from '#/modules/AudioEngine/useCases';
import { readFermenterEngineParameterValues } from '#/modules/Fermenter/useCases';

import { setModulationDependencies } from '../modulationDependencies';
import { buildOfflineModulatorPlans } from '../offlineModulatorSchedule';
import { resolveModulationBinding } from '../resolveModulationBinding';

registerDeviceEnginePorts();

describe('Fermenter snapshot modulation', () => {
    it('uses the snapshot base for live and offline mappings and refuses invalid snapshots', () => {
        setModulationDependencies({
            resolveAutomationValues: engineParameterAdmissionRegistry.resolveAutomation,
            updateDeviceParam: () => {},
            getPluginParamRange: () => ({ min: 20, max: 500, defaultValue: 100, automatable: true }),
            quantiseValue: ({ value }) => value,
        });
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
        const mapping = {
            targetTrackId: 'track',
            targetDeviceId: 'ferm',
            targetParamId: 'eqLowFreq',
            amount: 0.5,
        };
        const modulator = {
            id: 'lfo',
            name: 'LFO',
            trackId: 'track',
            kind: 'lfo' as const,
            config: {
                kind: 'lfo' as const,
                waveform: 'sine' as const,
                rate: 2,
                sync: true,
                phase: 0,
                depth: 1,
            },
            mappings: [mapping],
            enabled: true,
        };
        const original = trackStore.value;
        try {
            setTrackStoreState({ ...defaultTrackState, tracks: [track] });
            expect(resolveModulationBinding(mapping)?.baseValue).toBe(280);
            expect(buildOfflineModulatorPlans({ tracks: [track], modulators: [modulator] })[0]?.baseValue).toBe(280);
            const invalid = { ...device, deviceState: { version: 99, data: {} } };
            const invalidTrack = { ...track, devices: [invalid] };
            setTrackStoreState({ ...defaultTrackState, tracks: [invalidTrack] });
            expect(resolveModulationBinding(mapping)).toBeNull();
            expect(buildOfflineModulatorPlans({ tracks: [invalidTrack], modulators: [modulator] })).toEqual([]);
            expect(device.parameterValues).toEqual({});
        } finally {
            if (original) {
                setTrackStoreState(original);
            }
        }
    });
});
