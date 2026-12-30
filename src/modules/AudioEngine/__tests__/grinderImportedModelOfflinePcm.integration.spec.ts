import { describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, grinderNeuralLibraryStore, grinderStore } from '#/modules/Grinder/stores';
import {
    GRINDER_PRESETS,
    importGrinderNeuralModels,
    loadGrinderPatchWithAudio,
    prepareOfflineGrinder,
} from '#/modules/Grinder/useCases';

import { compileRuntimeGrinderNeuralPatch } from '../services/compileRuntimeGrinderNeuralPatch';
import { shippedWasmModule } from '../testing/shippedWasmModules';
import { GrinderInstance, initSync } from '../wasm/daw_dsp.js';
import { applyNeuralPatch } from '../worklets/grinderPresetControl';

const mocks = vi.hoisted(() => ({ pickFiles: vi.fn(), persist: vi.fn() }));

vi.mock('#/modules/Project/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/useCases')>()),
    pickFiles: mocks.pickFiles,
}));

vi.mock('#/modules/Grinder/repositories/neuralLibraryPersistence/persistGrinderNeuralLibrary', () => ({
    persistGrinderNeuralLibrary: mocks.persist,
}));

const RATE = 48_000;
const BLOCK = 128;
const WARMUP_BLOCKS = 32;
const SIGNAL_BLOCKS = 64;

function captureFile(name: string, swap: boolean): File {
    const weights = Array.from({ length: 50 }, (_, index) => ((index * 7) % 17 - 8) / 32);
    if (swap) {
        const second = weights[2]!;
        weights[2] = weights[4]!;
        weights[4] = second;
    }
    const document = {
        version: '0.5.4',
        architecture: 'WaveNet',
        config: {
            layers: [{
                input_size: 1,
                condition_size: 1,
                head_size: 1,
                channels: 2,
                kernel_size: 3,
                dilations: [1, 2],
                activation: 'Tanh',
                gated: false,
                head_bias: true,
            }],
            head: null,
            head_scale: 0.02,
        },
        weights,
        sample_rate: RATE,
        metadata: { name: 'Synthetic capture', modeled_by: 'QA', tone_type: 'high-gain', sample_rate: RATE },
    };
    return new File([JSON.stringify(document)], name, { type: 'application/json' });
}

function render(instance: GrinderInstance, memory: WebAssembly.Memory): number[] {
    const samples: number[] = [];
    for (let block = 0; block < WARMUP_BLOCKS + SIGNAL_BLOCKS; block++) {
        const left = new Float32Array(memory.buffer, instance.get_input_left_ptr(), BLOCK);
        const right = new Float32Array(memory.buffer, instance.get_input_right_ptr(), BLOCK);
        for (let frame = 0; frame < BLOCK; frame++) {
            const time = (block * BLOCK + frame) / RATE;
            const sample = 0.04 * Math.sin(2 * Math.PI * 173 * time) + 0.02 * Math.sin(2 * Math.PI * 431 * time);
            left[frame] = sample;
            right[frame] = sample;
        }
        const pointer = instance.process(BLOCK);
        const output = new Float32Array(memory.buffer, pointer, BLOCK);
        for (const sample of output) {
            expect(Number.isFinite(sample)).toBe(true);
            if (block >= WARMUP_BLOCKS) {
                samples.push(sample);
            }
        }
    }
    return samples;
}

describe('Grinder imported capture offline PCM', () => {
    it('renders distinct full models even when their scalar profiles match', async () => {
        const previousLibrary = grinderNeuralLibraryStore.value;
        const previousStore = grinderStore.value;
        const wasm = initSync({ module: shippedWasmModule('/wasm/daw-dsp/daw_dsp_bg.wasm') });
        const instances: GrinderInstance[] = [];
        try {
            grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
            mocks.pickFiles.mockResolvedValueOnce([captureFile('a.nam', false), captureFile('b.nam', true)]);
            mocks.persist.mockResolvedValue({ ok: true });
            const entries = await importGrinderNeuralModels();
            expect(mocks.pickFiles).toHaveBeenCalledOnce();
            expect(entries).toHaveLength(2);
            const [first, second] = entries;
            if (!first || !second) {
                throw new Error('Synthetic captures were not imported');
            }
            expect(first.profile.modelDigest).not.toBe(second.profile.modelDigest);
            expect({ ...first.profile, model: null, modelDigest: null }).toEqual({
                ...second.profile, model: null, modelDigest: null,
            });

            const outputs: number[][] = [];
            for (const entry of [first, second]) {
                const parameters: Record<string, number> = {};
                let selectedPatch: unknown;
                injectDependencies(loadGrinderPatchWithAudio, {
                    getAllTracks: () => [],
                    resolveEligibleDeviceWriteTarget: () => ({ status: 'eligible', trackId: 'guitar', deviceId: 'amp' }),
                    updateDeviceParam: (_track: string, _device: string, key: string, value: number) => {
                        parameters[key] = value;
                    },
                    updateDevicePatch: (_track: string, _device: string, patch: Record<string, unknown>) => {
                        selectedPatch = patch;
                    },
                    persistDeviceParam: () => {},
                });
                const preset = GRINDER_PRESETS[0];
                if (!preset) {
                    throw new Error('Grinder preset missing');
                }
                loadGrinderPatchWithAudio('amp', {
                    ...preset.patch,
                    engineMode: 'capture',
                    neuralEnabled: true,
                    neuralModelSource: 'imported',
                    neuralModelProfile: entry.profile,
                });
                function compilePatch(patch: unknown) {
                    const result = compileRuntimeGrinderNeuralPatch({
                        schemaVersion: 1,
                        command: 'apply-grinder-neural-patch',
                        target: { trackId: 'guitar', deviceId: 'amp', deviceType: 'grinder' },
                        patch,
                        correlation: { workletGeneration: 1, controlSequence: 1 },
                        scheduling: { targetFrame: null, deadlineFrame: null },
                    });
                    if (result.status !== 'compiled') {
                        throw new Error(result.reason);
                    }
                    return result.patch.patch;
                }
                const selected = compilePatch(selectedPatch);
                if (selected.neuralModelMode !== 'imported' || !selected.modelJson) {
                    throw new Error('Selected capture has no model');
                }

                const instance = new GrinderInstance(RATE);
                instances.push(instance);
                for (const [key, value] of Object.entries(parameters)) {
                    instance.set_param(key, value);
                }
                await prepareOfflineGrinder({
                    deviceId: 'amp',
                    captured: { parameterValues: parameters },
                    applyPatch: (patch) => {
                        const compiled = compilePatch(patch);
                        if (compiled.neuralModelMode !== 'imported') {
                            throw new Error('Offline capture is not imported');
                        }
                        expect(compiled.modelJson).toBe(selected.modelJson);
                        applyNeuralPatch(instance, compiled, { current: null });
                    },
                });
                expect(instance.has_loaded_neural_model()).toBe(true);
                outputs.push(render(instance, wasm.memory));
                expect(instance.get_neural_warmup_progress()).toBe(1);
            }
            const [a, b] = outputs;
            if (!a || !b) {
                throw new Error('Missing rendered captures');
            }
            const energy = a.reduce((sum, sample) => sum + sample * sample, 0);
            const difference = a.reduce((sum, sample, index) => sum + (sample - b[index]!) ** 2, 0);
            expect(energy).toBeGreaterThan(0);
            expect(difference).toBeGreaterThan(1e-12);
        } finally {
            for (const instance of instances) {
                instance.free();
            }
            grinderNeuralLibraryStore.set(previousLibrary);
            grinderStore.set(previousStore);
        }
    });
});
