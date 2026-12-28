import { describe, expect, it } from 'vitest';

import { setModulationDependencies } from '../modulationDependencies';
import { buildOfflineModulatorPlans } from '../offlineModulatorSchedule';

describe('buildOfflineModulatorPlans', () => {
    it('throws the port error naming its registrar when modulation dependencies are not registered', () => {
        const modulator = {
            id: 'lfo-1',
            name: 'LFO',
            trackId: 'track-1',
            kind: 'lfo' as const,
            config: { kind: 'lfo' as const, waveform: 'sine' as const, rate: 4, sync: true, phase: 0, depth: 1 },
            mappings: [{ targetTrackId: 'track-1', targetDeviceId: 'device-1', targetParamId: 'cutoff', amount: 0.5 }],
            enabled: true,
        };
        const tracks = [
            {
                id: 'track-1',
                devices: [{ id: 'device-1', type: 'builtin-filter', parameterValues: { cutoff: 500 } }],
            },
        ];

        expect(() => buildOfflineModulatorPlans({ tracks, modulators: [modulator] })).toThrow(
            'modulationDependenciesPort.read: modulation dependencies are not registered; call setModulationDependencies()'
        );
    });

    it('classifies whether a resolved release mapping can increase its base', () => {
        setModulationDependencies({
            updateDeviceParam: () => {},
            getPluginParamRange: () => ({ min: 0.001, max: 5, defaultValue: 0.3, automatable: true }),
            quantiseValue: ({ value }) => value,
        });
        const tracks = [
            { id: 'track', devices: [{ id: 'synth', type: 'builtin-synth', parameterValues: { release: 0.3 } }] },
        ];
        const lfo = {
            id: 'lfo',
            name: 'LFO',
            trackId: 'track',
            kind: 'lfo' as const,
            config: { kind: 'lfo' as const, waveform: 'sine' as const, rate: 2, sync: true, phase: 0, depth: 1 },
            mappings: [{ targetTrackId: 'track', targetDeviceId: 'synth', targetParamId: 'release', amount: 0.5 }],
            enabled: true,
        };
        const classify = (modulator: typeof lfo) => buildOfflineModulatorPlans({ tracks, modulators: [modulator] })[0];
        expect(classify(lfo)).toMatchObject({ canModulate: true, canIncrease: true, paramMax: 5 });
        expect(classify({ ...lfo, mappings: [{ ...lfo.mappings[0]!, amount: -0.5 }] })).toMatchObject({
            canModulate: true,
            canIncrease: false,
        });
        expect(classify({ ...lfo, mappings: [{ ...lfo.mappings[0]!, amount: 0 }] })).toMatchObject({
            canModulate: false,
            canIncrease: false,
        });
        expect(classify({ ...lfo, config: { ...lfo.config, depth: 0 } })).toMatchObject({
            canModulate: false,
            canIncrease: false,
        });
        expect(buildOfflineModulatorPlans({ tracks, modulators: [{ ...lfo, enabled: false }] })).toEqual([]);
        const stopped = {
            ...lfo,
            kind: 'step' as const,
            config: { kind: 'step' as const, steps: [0, 1], rate: 0, smooth: 0 },
        };
        expect(buildOfflineModulatorPlans({ tracks, modulators: [stopped] })[0]).toMatchObject({
            canModulate: false,
            canIncrease: false,
        });
        expect(
            buildOfflineModulatorPlans({
                tracks,
                modulators: [{ ...stopped, config: { ...stopped.config, steps: [0.5, 0] } }],
            })[0]
        ).toMatchObject({ canModulate: true, canIncrease: true });
    });
});
