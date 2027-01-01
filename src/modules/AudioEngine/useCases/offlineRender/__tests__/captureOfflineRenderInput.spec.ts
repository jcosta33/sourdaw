import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { createTrack } from '#/modules/Arrangement/useCases';
import { modulationStore } from '#/modules/Automation/stores';
import { buildOfflineModulatorPlans, setModulationDependencies } from '#/modules/Automation/useCases';
import { DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, grinderNeuralLibraryStore } from '#/modules/Grinder/stores';
import { projectPpqEndpoints, resolveTempoAtBeat } from '#/modules/Transport/useCases';

import { setAudioDeviceRuntimeSink } from '../../../engine/audioDeviceRuntimeSink';
import { configureOfflinePpqEndpointProjection } from '../../configureOfflinePpqEndpointProjection';
import { captureOfflineRenderInput } from '../captureOfflineRenderInput';
import { type OfflineRenderProjectSource, type OfflineRenderRuntimeSource } from '../OfflineRenderSource';

const LEGACY_IMPORTED_SCALARS = {
    neuralEnabled: 1,
    engineMode: 1,
    neuralModelMode: 1,
    neuralCustomTier: 0,
    neuralCustomInputDrive: 1.2,
    neuralCustomAsymmetry: 0.1,
    neuralCustomOutputTrim: 0.9,
    neuralCustomContourMix: 0.3,
    neuralCustomLstmBias: 0.05,
};

function makeProjectWithGrinder(device: {
    id: string;
    type?: string;
    bypassed?: boolean;
    mutedTrack?: boolean;
    parameterValues: Record<string, number>;
}): OfflineRenderProjectSource {
    const track = {
        ...createTrack({ id: 'guitar-1', name: 'Guitar', kind: 'audio' }),
        muted: device.mutedTrack ?? false,
        devices: [
            {
                id: device.id,
                name: 'Grinder',
                type: device.type ?? 'grinder',
                bypassed: device.bypassed ?? false,
                parameterValues: device.parameterValues,
            },
        ],
    };
    return {
        tracks: { tracks: [track], selectedTrackId: null, ghostClips: [] },
        midi: null,
        transport: null,
        tempoMap: null,
        timeSignatureMap: null,
        automationLanes: [],
        takeLanes: null,
        gainEnvelopes: {},
        sidechainRoutes: [],
        grooveTemplates: null,
        chordTrack: null,
        yeastProcessorsByDevice: {},
    };
}

function makeEmptyRuntime(): OfflineRenderRuntimeSource {
    return {
        buffers: { get: () => undefined },
        deviceLatencyMs: new Map(),
        loadedExternalInstanceIds: new Set(),
        externalPluginParameters: null,
        calibrationByDevice: new Map(),
        soloMode: 'sip',
    };
}

describe('captureOfflineRenderInput', () => {
    beforeEach(() => {
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        configureOfflinePpqEndpointProjection({ project: projectPpqEndpoints, resolveTempoAtBeat });
        registerDeviceEnginePorts();
    });

    afterEach(() => {
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    });

    it('captures the admitted synth release rack for later offline scheduling', () => {
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        setModulationDependencies({
            updateDeviceParam: () => {},
            getPluginParamRange: (deviceType, parameterId) => {
                if (deviceType === 'builtin-synth' && parameterId === 'release') {
                    return { min: 0.001, max: 5, defaultValue: 0.3, automatable: true };
                }
                return null;
            },
            quantiseValue: ({ value }) => value,
        });
        const project = makeProjectWithGrinder({
            id: 'synth-1',
            type: 'builtin-synth',
            parameterValues: { release: 0.3 },
        });
        const tracks = project.tracks!.tracks;
        const rack = [
            {
                id: 'lfo-1',
                name: 'Release LFO',
                trackId: 'guitar-1',
                kind: 'lfo' as const,
                config: { kind: 'lfo' as const, waveform: 'square' as const, rate: 2, sync: true, phase: 0, depth: 1 },
                mappings: [
                    { targetTrackId: 'guitar-1', targetDeviceId: 'synth-1', targetParamId: 'release', amount: 1 },
                ],
                enabled: true,
            },
        ];
        modulationStore.set({ modulators: rack });
        try {
            const plans = buildOfflineModulatorPlans({ tracks });
            expect(plans).toHaveLength(1);
            expect(plans[0]).toMatchObject({
                targetTrackId: 'guitar-1',
                deviceId: 'synth-1',
                parameterId: 'release',
                paramMax: 5,
            });
            expect(plans[0]!.deltaAtBeat(0.5)).toBeCloseTo(4.999, 6);
            const captured = captureOfflineRenderInput(
                { durationBeats: 4, sampleRate: 48_000 },
                { project, runtime: makeEmptyRuntime() }
            );
            const explicitEmpty = captureOfflineRenderInput(
                { durationBeats: 4, sampleRate: 48_000, modulators: [] },
                { project, runtime: makeEmptyRuntime() }
            );
            expect(explicitEmpty.scheduling.modulators).toEqual([]);
            modulationStore.set({ modulators: [] });
            expect(captured.scheduling.modulators).toEqual(rack);
        } finally {
            modulationStore.set({ modulators: [] });
        }
    });

    it('does not throw on cold boot for a Grinder carrying NAM digest words, omits nativeDevices, and populates instruments', () => {
        const capturedInstrument = vi.fn(async () => {});
        const captureOfflineInstrument = vi.fn(() => capturedInstrument);
        setAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), captureOfflineInstrument });

        const captured = captureOfflineRenderInput(
            { durationBeats: 4, sampleRate: 48_000 },
            {
                project: makeProjectWithGrinder({
                    id: 'grinder-1',
                    parameterValues: {
                        neuralEnabled: 1,
                        engineMode: 1,
                        neuralModelMode: 1,
                        neuralCustomModelDigest0: 0xdeadbeef,
                    },
                }),
                runtime: makeEmptyRuntime(),
            }
        );

        expect(captureOfflineInstrument).toHaveBeenCalledTimes(1);
        expect(captured.instruments.get('grinder-1')).toBe(capturedInstrument);
        expect(captured.nativeDevices.has('grinder-1')).toBe(false);
    });

    it('skips synchronous native projection for partial digests (Digest1..3 without Digest0), including bypassed/muted tracks and mixed case', () => {
        const capturedInstrument = vi.fn(async () => {});
        setAudioDeviceRuntimeSink({
            ...createNoopAudioDeviceRuntimeSink(),
            captureOfflineInstrument: vi.fn(() => capturedInstrument),
        });

        for (const scenario of [
            {
                id: 'grinder-d2',
                type: 'Grinder',
                bypassed: false,
                mutedTrack: false,
                digestKey: 'neuralCustomModelDigest2',
            },
            {
                id: 'grinder-bypassed',
                type: 'grinder',
                bypassed: true,
                mutedTrack: false,
                digestKey: 'neuralCustomModelDigest1',
            },
            {
                id: 'grinder-muted',
                type: 'grinder',
                bypassed: false,
                mutedTrack: true,
                digestKey: 'neuralCustomModelDigest3',
            },
        ]) {
            const captured = captureOfflineRenderInput(
                { durationBeats: 4, sampleRate: 48_000 },
                {
                    project: makeProjectWithGrinder({
                        id: scenario.id,
                        type: scenario.type,
                        bypassed: scenario.bypassed,
                        mutedTrack: scenario.mutedTrack,
                        parameterValues: { neuralModelMode: 1, [scenario.digestKey]: 0x1234 },
                    }),
                    runtime: makeEmptyRuntime(),
                }
            );

            expect(captured.instruments.get(scenario.id)).toBe(capturedInstrument);
            expect(captured.nativeDevices.has(scenario.id)).toBe(false);
        }
    });

    it('skips synchronous native projection for a legacy scalar-only imported Grinder without digest words', () => {
        const capturedInstrument = vi.fn(async () => {});
        setAudioDeviceRuntimeSink({
            ...createNoopAudioDeviceRuntimeSink(),
            captureOfflineInstrument: vi.fn(() => capturedInstrument),
        });

        const captured = captureOfflineRenderInput(
            { durationBeats: 4, sampleRate: 48_000 },
            {
                project: makeProjectWithGrinder({
                    id: 'grinder-legacy',
                    parameterValues: LEGACY_IMPORTED_SCALARS,
                }),
                runtime: makeEmptyRuntime(),
            }
        );

        expect(captured.instruments.get('grinder-legacy')).toBe(capturedInstrument);
        expect(captured.nativeDevices.has('grinder-legacy')).toBe(false);
    });

    it('still captures nativeDevices for a built-in Grinder (positive control)', () => {
        const capturedInstrument = vi.fn(async () => {});
        setAudioDeviceRuntimeSink({
            ...createNoopAudioDeviceRuntimeSink(),
            captureOfflineInstrument: vi.fn(() => capturedInstrument),
        });

        const captured = captureOfflineRenderInput(
            { durationBeats: 4, sampleRate: 48_000 },
            {
                project: makeProjectWithGrinder({
                    id: 'grinder-builtin',
                    parameterValues: { neuralEnabled: 1, neuralModelMode: 0, neuralModelSlot: 2 },
                }),
                runtime: makeEmptyRuntime(),
            }
        );

        expect(captured.instruments.get('grinder-builtin')).toBe(capturedInstrument);
        expect(captured.nativeDevices.has('grinder-builtin')).toBe(true);
    });

    it('keeps a reverted built-in Grinder carrying stale additive digest words in nativeDevices', () => {
        const capturedInstrument = vi.fn(async () => {});
        setAudioDeviceRuntimeSink({
            ...createNoopAudioDeviceRuntimeSink(),
            captureOfflineInstrument: vi.fn(() => capturedInstrument),
        });

        const captured = captureOfflineRenderInput(
            { durationBeats: 4, sampleRate: 48_000 },
            {
                project: makeProjectWithGrinder({
                    id: 'grinder-reverted-builtin',
                    parameterValues: {
                        neuralEnabled: 1,
                        neuralModelMode: 0,
                        neuralModelSlot: 2,
                        neuralCustomModelDigest0: 0x0102,
                        neuralCustomModelDigest1: 0x0304,
                    },
                }),
                runtime: makeEmptyRuntime(),
            }
        );

        expect(captured.instruments.get('grinder-reverted-builtin')).toBe(capturedInstrument);
        expect(captured.nativeDevices.has('grinder-reverted-builtin')).toBe(true);
    });

    it('keeps a Grinder with incomplete or non-finite legacy scalar keys in nativeDevices instead of forcing Web Audio', () => {
        const capturedInstrument = vi.fn(async () => {});
        setAudioDeviceRuntimeSink({
            ...createNoopAudioDeviceRuntimeSink(),
            captureOfflineInstrument: vi.fn(() => capturedInstrument),
        });

        const scenarios: readonly { id: string; type?: string; parameterValues: Record<string, number> }[] = [
            {
                id: 'gluten-with-imported-digest',
                type: 'gluten',
                parameterValues: {
                    neuralModelMode: 1,
                    neuralCustomModelDigest0: 0x0102,
                    neuralCustomModelDigest1: 0x0304,
                },
            },
            {
                id: 'gluten-with-imported-legacy-scalars',
                type: 'gluten',
                parameterValues: LEGACY_IMPORTED_SCALARS,
            },
            {
                id: 'grinder-string-mode-digest',
                parameterValues: {
                    neuralModelMode: '1' as unknown as number,
                    neuralCustomModelDigest0: 0x0102,
                    neuralCustomModelDigest1: 0x0304,
                },
            },
            {
                id: 'grinder-string-mode-scalars',
                parameterValues: {
                    ...LEGACY_IMPORTED_SCALARS,
                    neuralModelMode: '1' as unknown as number,
                },
            },
            {
                id: 'grinder-5-of-6',
                parameterValues: {
                    neuralModelMode: 1,
                    neuralCustomTier: 0,
                    neuralCustomInputDrive: 1.2,
                    neuralCustomAsymmetry: 0.1,
                    neuralCustomOutputTrim: 0.9,
                    neuralCustomContourMix: 0.3,
                },
            },
            {
                id: 'grinder-nan-scalar',
                parameterValues: {
                    ...LEGACY_IMPORTED_SCALARS,
                    neuralCustomLstmBias: Number.POSITIVE_INFINITY,
                },
            },
            {
                id: 'grinder-mode-boundary-0-5-digest',
                parameterValues: {
                    neuralModelMode: 0.5,
                    neuralCustomModelDigest0: 0x0102,
                    neuralCustomModelDigest1: 0x0304,
                    neuralCustomModelDigest2: 0x0506,
                    neuralCustomModelDigest3: 0x0708,
                },
            },
            {
                id: 'grinder-mode-boundary-0-5-scalars',
                parameterValues: {
                    ...LEGACY_IMPORTED_SCALARS,
                    neuralModelMode: 0.5,
                },
            },
            {
                id: 'grinder-mode-nan-digest',
                parameterValues: {
                    neuralModelMode: Number.NaN,
                    neuralCustomModelDigest0: 0x0102,
                    neuralCustomModelDigest1: 0x0304,
                    neuralCustomModelDigest2: 0x0506,
                    neuralCustomModelDigest3: 0x0708,
                },
            },
            {
                id: 'grinder-mode-nan-scalars',
                parameterValues: {
                    ...LEGACY_IMPORTED_SCALARS,
                    neuralModelMode: Number.NaN,
                },
            },
            {
                id: 'grinder-cleared-digest-only',
                parameterValues: {
                    neuralModelMode: 1,
                    neuralCustomModelDigest0: -1,
                    neuralCustomModelDigest1: -1,
                    neuralCustomModelDigest2: -1,
                    neuralCustomModelDigest3: -1,
                },
            },
        ];
        for (const scenario of scenarios) {
            const captured = captureOfflineRenderInput(
                { durationBeats: 4, sampleRate: 48_000 },
                {
                    project: makeProjectWithGrinder({
                        id: scenario.id,
                        type: scenario.type,
                        parameterValues: scenario.parameterValues,
                    }),
                    runtime: makeEmptyRuntime(),
                }
            );

            expect(captured.instruments.get(scenario.id)).toBe(capturedInstrument);
            expect(captured.nativeDevices.has(scenario.id)).toBe(true);
        }
    });
});
