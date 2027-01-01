import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerCompoundModulationRestore } from '#/app/registerCompoundModulationRestore';
import { defaultTrackState } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { modulationStore } from '#/modules/Automation/stores';
import {
    applyModulationToEngine,
    clearAppliedModulationValues,
    setModulationDependencies,
} from '#/modules/Automation/useCases';

import { type AudioGraphBackend, type AudioGraphDeviceParameterTarget } from '../../../models/AudioGraphBackend';
import { type EngineTransportPosition } from '../../../models/EngineTransportPosition';
import { captureGlutenFeedAuthority } from '../captureGlutenFeedAuthority';
import { captureGlutenRecoveryWitness } from '../captureGlutenRecoveryWitness';
import { clearGlutenModulationRecovery } from '../clearGlutenModulationRecovery';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { observeGlutenModulationRecovery } from '../observeGlutenModulationRecovery';
import { recordGlutenModulationRefusal } from '../recordGlutenModulationRefusal';
import { resetGlutenModulationRecovery } from '../resetGlutenModulationRecovery';

const leaf: AudioGraphDeviceParameterTarget = {
    kind: 'device-parameter',
    trackId: 'track',
    deviceId: 'gluten',
    parameterId: 'threshold',
};
const reading: EngineTransportPosition = {
    running: false,
    playing: true,
    positionSeconds: 0,
    playheadFrame: 0,
    loopWraps: 0,
    batchesApplied: 32,
    tempo: 120,
    timeSigNum: 4,
    timeSigDenom: 4,
    masterPeak: 0,
    stripPeaks: {},
    tunerTelemetry: {},
    engineId: 'engine',
    engineIncarnation: 'instance',
};
const write = vi.fn();
const backend: AudioGraphBackend = { backendId: 'test', apply: vi.fn(), dispose: () => {} };

beforeEach(() => {
    registerCompoundModulationRestore();
    resetGlutenModulationRecovery();
    clearAppliedModulationValues();
    write.mockClear();
    nativeLiveGraphSession.backend = backend;
    nativeLiveGraphSession.carriedStripIds = new Set(['track']);
    nativeLiveGraphSession.nativeChainByStripId = new Map([['track', ['gluten']]]);
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [
            {
                ...createTrack({ id: 'track', name: 'Bus', kind: 'bus' }),
                devices: [
                    {
                        id: 'gluten',
                        name: 'Gluten',
                        type: 'gluten',
                        bypassed: false,
                        parameterValues: { threshold: -18 },
                    },
                ],
            },
        ],
    });
    setModulationDependencies({
        updateDeviceParam: write,
        getPluginParamRange: () => ({ min: -60, max: 0, defaultValue: -18, automatable: true }),
        quantiseValue: ({ value }) => value,
    });
    modulationStore.set({
        modulators: [
            {
                id: 'lfo',
                name: 'LFO',
                trackId: 'track',
                kind: 'lfo',
                config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                mappings: [
                    { targetTrackId: 'track', targetDeviceId: 'gluten', targetParamId: 'threshold', amount: 0.1 },
                ],
                enabled: true,
            },
        ],
    });
    applyModulationToEngine(1, 100);
    write.mockClear();
    observeGlutenModulationRecovery(reading, 7, 0, captureGlutenFeedAuthority());
    recordGlutenModulationRefusal(leaf, backend, captureGlutenRecoveryWitness());
});

afterEach(() => {
    resetGlutenModulationRecovery();
    clearAppliedModulationValues();
    modulationStore.set({ modulators: [] });
    setTrackStoreState(structuredClone(defaultTrackState));
    nativeLiveGraphSession.backend = null;
    nativeLiveGraphSession.carriedStripIds = new Set();
    nativeLiveGraphSession.nativeChainByStripId = new Map();
});

describe('native Gluten modulation recovery authority', () => {
    it.each(['incarnation', 'disabled', 'accepted', 'session', 'stalled'] as const)(
        'drops or withholds %s recovery',
        (scenario) => {
            if (scenario === 'disabled') {
                modulationStore.set({ modulators: [] });
            }
            if (scenario === 'accepted') {
                clearGlutenModulationRecovery(leaf);
            }
            if (scenario === 'session') {
                nativeLiveGraphSession.rearmEpoch += 1;
            }
            const resumed = {
                ...reading,
                running: scenario !== 'stalled',
                engineIncarnation: scenario === 'incarnation' ? 'other' : 'instance',
            };
            observeGlutenModulationRecovery(resumed, 7, performance.now() / 1000 + 1, captureGlutenFeedAuthority());
            applyModulationToEngine(1, 100);
            expect(write).not.toHaveBeenCalled();
        }
    );

    it.each(['disabled', 'accepted', 'session'] as const)('does not consume a ready marker after %s', (scenario) => {
        const original = modulationStore.value;
        observeGlutenModulationRecovery(
            { ...reading, running: true },
            7,
            performance.now() / 1000 + 1,
            captureGlutenFeedAuthority()
        );
        if (scenario === 'disabled') {
            modulationStore.set({ modulators: [] });
            if (original) {
                modulationStore.set(original);
            }
        }
        if (scenario === 'accepted') {
            clearGlutenModulationRecovery(leaf);
        }
        if (scenario === 'session') {
            nativeLiveGraphSession.rearmEpoch += 1;
        }
        applyModulationToEngine(1, 100);
        expect(write).not.toHaveBeenCalled();
    });
});
