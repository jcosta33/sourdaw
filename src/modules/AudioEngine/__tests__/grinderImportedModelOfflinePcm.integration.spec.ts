import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';

import { configureDeviceRuntimeSink } from '#/app/configureDeviceRuntimeSink';
import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { createTrack } from '#/modules/Arrangement/useCases';
import {
    DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
    grinderNeuralLibraryStore,
    grinderStore,
} from '#/modules/Grinder/stores';
import {
    GRINDER_PRESETS,
    importGrinderNeuralModels,
    loadGrinderPatchWithAudio,
    restoreGrinderNeuralLibrary,
} from '#/modules/Grinder/useCases';
import { GRINDER_NEURAL_DIGEST_PARAM_KEYS } from '#/utils/grinderNeuralParameterLaw';

import { GRINDER_AUDIO_PARAM_NAMES } from '../models/GrinderRuntimeControl';
import { importWorkletProcessor } from '../testing/importWorkletProcessor';
import { shippedWasmModule } from '../testing/shippedWasmModules';
import {
    createNullTestRenderHarness,
    type HarnessRenderContext,
} from '../useCases/offlineRender/__tests__/nullTestRenderHarness';
import { GrinderInstance } from '../wasm/daw_dsp.js';

const mocks = vi.hoisted(() => ({
    pickFiles: vi.fn(),
    resolveContext: vi.fn(),
    scheduleClips: vi.fn(),
}));

vi.mock('../useCases/offlineRender/resolveRenderContext', () => ({ resolveRenderContext: mocks.resolveContext }));
vi.mock('../useCases/offlineRender/scheduleTrackClips', () => ({ scheduleTrackClips: mocks.scheduleClips }));

// The harness does not forward AudioWorkletNode processorOptions to its processor constructor.
vi.mock('../transformers/resolveProcessorWasmModule', () => ({ resolveProcessorWasmModule: () => wasmModule }));
vi.mock('#/infra/audioWorklet/workletInitShared', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/infra/audioWorklet/workletInitShared')>()),
    fetchWasmModule: async () => ({ module: wasmModule, commit() {}, release() {} }),
    fetchCompiledWasmModule: (url: string) => Promise.resolve(shippedWasmModule(url)),
}));

vi.mock('#/modules/Project/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/useCases')>()),
    pickFiles: mocks.pickFiles,
}));

const RATE = 48_000;
const BLOCK = 128;
const WARMUP_BLOCKS = 32;
const SIGNAL_BLOCKS = 64;

function captureFile(name: string, swap: boolean): File {
    const weights = Array.from({ length: 50 }, (_, index) => (((index * 7) % 17) - 8) / 32);
    if (swap) {
        const second = weights[2]!;
        weights[2] = weights[4]!;
        weights[4] = second;
    }
    const document = {
        version: '0.5.4',
        architecture: 'WaveNet',
        config: {
            layers: [
                {
                    input_size: 1,
                    condition_size: 1,
                    head_size: 1,
                    channels: 2,
                    kernel_size: 3,
                    dilations: [1, 2],
                    activation: 'Tanh',
                    gated: false,
                    head_bias: true,
                },
            ],
            head: null,
            head_scale: 0.02,
        },
        weights,
        sample_rate: RATE,
        metadata: { name: 'Synthetic capture', modeled_by: 'QA', tone_type: 'high-gain', sample_rate: RATE },
    };
    return new File([JSON.stringify(document)], name, { type: 'application/json' });
}

const wasmModule = new WebAssembly.Module(readFileSync(resolve('public/wasm/daw-dsp/daw_dsp_bg.wasm')));
const harness = createNullTestRenderHarness();

function createWorkletNode(context: unknown, name: string, options?: AudioWorkletNodeOptions) {
    const node = new harness.AudioWorkletNode(context, name, options);
    if (typeof node !== 'object' || node === null || !('port' in node)) {
        throw new Error('Harness worklet has no port');
    }
    const port = node.port;
    if (typeof port !== 'object' || port === null) {
        throw new Error('Harness worklet port is invalid');
    }
    if (name === 'grinder-processor') {
        if (!('parameters' in node) || !(node.parameters instanceof Map) || !('processor' in node)) {
            throw new Error('Harness worklet controls are unavailable');
        }
        const processor = node.processor;
        if (typeof processor !== 'object' || processor === null || !('process' in processor)) {
            throw new Error('Harness processor is unavailable');
        }
        const process = processor.process;
        if (typeof process !== 'function') {
            throw new TypeError('Harness processor has no process method');
        }
        const values: Record<string, Float32Array> = {};
        for (const key of GRINDER_AUDIO_PARAM_NAMES) {
            node.parameters.set(key, {
                setTargetAtTime(value: number) {
                    values[key] = Float32Array.of(value);
                },
            });
        }
        Object.defineProperty(node, 'processor', {
            value: {
                process(inputs: Float32Array[][], outputs: Float32Array[][]) {
                    return process.call(processor, inputs, outputs, values);
                },
            },
        });
    }
    const events = new EventTarget();
    let onmessage: ((event: MessageEvent) => void) | null = null;
    Object.defineProperties(port, {
        onmessage: {
            configurable: true,
            get: () => (event: MessageEvent) => {
                onmessage?.(event);
                events.dispatchEvent(new MessageEvent('message', { data: event.data }));
            },
            set: (handler: ((event: MessageEvent) => void) | null) => {
                onmessage = handler;
            },
        },
        addEventListener: { value: events.addEventListener.bind(events) },
        removeEventListener: { value: events.removeEventListener.bind(events) },
    });
    return node;
}

async function render(parameters: Record<string, number>) {
    const track = {
        ...createTrack({ id: 'guitar', name: 'Guitar', kind: 'audio', withoutDefaultDevice: true }),
        gain: 1,
        devices: [{ id: 'amp', name: 'Grinder', type: 'grinder', bypassed: false, parameterValues: parameters }],
    };
    mocks.resolveContext.mockReturnValue({
        tracks: { tracks: [track] },
        midi: {},
        transport: null,
        defaultTempo: 120,
        changes: [],
        durationSeconds: ((WARMUP_BLOCKS + SIGNAL_BLOCKS) * BLOCK) / RATE,
        projectMidiEvents: vi.fn(),
        selectMidiEventProbability: vi.fn(() => true),
        projectChordPitch: ({ pitch }: { pitch: number }) => pitch,
        projectPpqEndpoints: vi.fn(),
        resolveTempoAtBeat: ({ defaultTempo }: { defaultTempo: number }) => defaultTempo,
        processYeastMidi: vi.fn(),
    });
    mocks.scheduleClips.mockImplementation((args: { offlineCtx: HarnessRenderContext; trackInputNode: unknown }) => {
        const samples = Float32Array.from({ length: (WARMUP_BLOCKS + SIGNAL_BLOCKS) * BLOCK }, (_, frame) => {
            const time = frame / RATE;
            return 0.04 * Math.sin(2 * Math.PI * 173 * time) + 0.02 * Math.sin(2 * Math.PI * 431 * time);
        });
        args.offlineCtx.createSignalSource({ left: samples, right: samples }).connect(args.trackInputNode);
        return Promise.resolve();
    });
    const frameDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'currentFrame');
    if (!frameDescriptor) {
        throw new Error('Harness frame clock is missing');
    }
    const savedFrameDescriptor = frameDescriptor;
    class OfflineContext extends harness.OfflineAudioContext {
        constructor(...args: ConstructorParameters<typeof harness.OfflineAudioContext>) {
            super(...args);
            const startRendering = this.startRendering.bind(this);
            this.startRendering = () => {
                Object.defineProperty(globalThis, 'currentFrame', savedFrameDescriptor);
                return startRendering();
            };
        }
    }
    Object.defineProperty(globalThis, 'currentFrame', { configurable: true, value: 0 });
    vi.stubGlobal('OfflineAudioContext', OfflineContext);
    try {
        const { renderOffline } = await import('../useCases/renderOffline');
        return await renderOffline({
            durationBeats: (((WARMUP_BLOCKS + SIGNAL_BLOCKS) * BLOCK) / RATE) * 2,
            sampleRate: RATE,
            onWarning: (message) => {
                throw new Error(message);
            },
        });
    } finally {
        Object.defineProperty(globalThis, 'currentFrame', frameDescriptor);
    }
}

describe('Grinder imported capture offline PCM', () => {
    it('renders distinct full models even when their scalar profiles match', async () => {
        const previousLibrary = grinderNeuralLibraryStore.value;
        const previousStore = grinderStore.value;
        const workletGlobals = ['currentFrame', 'sampleRate'].map((key) => ({
            key,
            descriptor: Object.getOwnPropertyDescriptor(globalThis, key),
        }));
        try {
            vi.stubGlobal('indexedDB', new IDBFactory());
            harness.installWorkletGlobals({ sampleRate: RATE });
            vi.stubGlobal('AudioBuffer', MockAudioBuffer);
            vi.stubGlobal('AudioWorkletNode', createWorkletNode);
            vi.stubGlobal('OfflineAudioContext', harness.OfflineAudioContext);
            await importWorkletProcessor('metering-processor');
            await importWorkletProcessor('grinder-processor');
            configureDeviceRuntimeSink();
            grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
            mocks.pickFiles.mockResolvedValueOnce([captureFile('a.nam', false), captureFile('b.nam', true)]);
            const entries = await importGrinderNeuralModels();
            expect(mocks.pickFiles).toHaveBeenCalledOnce();
            expect(entries).toHaveLength(2);
            expect(grinderNeuralLibraryStore.value?.error).toBeNull();
            grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, entries: [] });
            await restoreGrinderNeuralLibrary();
            expect(grinderNeuralLibraryStore.value?.entries).toHaveLength(entries.length);
            expect(grinderNeuralLibraryStore.value?.entries).toEqual(expect.arrayContaining(entries));
            const [first, second] = entries;
            if (!first || !second) {
                throw new Error('Synthetic captures were not imported');
            }
            expect(first.profile.modelDigest).not.toBe(second.profile.modelDigest);
            expect({ ...first.profile, model: null, modelDigest: null }).toEqual({
                ...second.profile,
                model: null,
                modelDigest: null,
            });

            const outputs: Float32Array[] = [];
            const scalars: Record<string, number>[] = [];
            for (const entry of [first, second, second, first]) {
                const parameters: Record<string, number> = {};
                injectDependencies(loadGrinderPatchWithAudio, {
                    getAllTracks: () => [],
                    resolveEligibleDeviceWriteTarget: () => ({
                        status: 'eligible',
                        trackId: 'guitar',
                        deviceId: 'amp',
                    }),
                    updateDeviceParam: (_track: string, _device: string, key: string, value: number) => {
                        parameters[key] = value;
                    },
                    updateDevicePatch: () => {},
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
                const digestKeys: readonly string[] = GRINDER_NEURAL_DIGEST_PARAM_KEYS;
                const scalar = Object.fromEntries(
                    Object.entries(parameters).filter(([key]) => !digestKeys.includes(key))
                );
                scalars.push(scalar);
                const model = entry.profile.model;
                if (!model || model.version === null || model.sampleRate === null) {
                    throw new Error('Synthetic capture lacks required model fields');
                }
                const expectedModel = JSON.stringify({
                    architecture: model.architecture,
                    config: model.config,
                    weights: model.weights,
                    version: model.version,
                    sample_rate: model.sampleRate,
                });
                const loadModel = vi.spyOn(GrinderInstance.prototype, 'load_neural_model');
                let buffer: AudioBuffer;
                try {
                    buffer = await render(parameters);
                    expect(loadModel).toHaveBeenCalledTimes(1);
                    expect(loadModel).toHaveBeenCalledWith(expectedModel);
                } finally {
                    loadModel.mockRestore();
                }
                const samples = buffer.getChannelData(0).slice(WARMUP_BLOCKS * BLOCK);
                expect(samples.length).toBeGreaterThan(0);
                expect(samples.every(Number.isFinite)).toBe(true);
                expect(samples.some((sample) => sample !== 0)).toBe(true);
                outputs.push(samples);
            }
            const [a, b, repeatB, repeatA] = outputs;
            const [scalarParameters, ...otherScalars] = scalars;
            if (!a || !b || !repeatA || !repeatB || !scalarParameters) {
                throw new Error('Missing rendered captures');
            }
            expect(otherScalars).toEqual([scalarParameters, scalarParameters, scalarParameters]);
            expect(repeatA).toEqual(a);
            expect(repeatB).toEqual(b);
            expect(a).not.toEqual(b);

            grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [] });
            const loadModel = vi.spyOn(GrinderInstance.prototype, 'load_neural_model');
            try {
                const control = await render(scalarParameters);
                expect(loadModel).not.toHaveBeenCalled();
                const samples = control.getChannelData(0).slice(WARMUP_BLOCKS * BLOCK);
                expect(samples.length).toBeGreaterThan(0);
                expect(samples.every(Number.isFinite)).toBe(true);
                expect(samples.some((sample) => sample !== 0)).toBe(true);
                expect(samples).not.toEqual(a);
                expect(samples).not.toEqual(b);
            } finally {
                loadModel.mockRestore();
            }
        } finally {
            vi.unstubAllGlobals();
            for (const { key, descriptor } of workletGlobals) {
                if (descriptor) {
                    Object.defineProperty(globalThis, key, descriptor);
                } else {
                    Reflect.deleteProperty(globalThis, key);
                }
            }
            grinderNeuralLibraryStore.set(previousLibrary);
            grinderStore.set(previousStore);
        }
    });
});
