import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

import {
    getToasterPresetDeviceState,
    prepareOfflineToaster,
    projectToasterKitToNativePatch,
} from '#/modules/Toaster/useCases';

import { installWorkletGlobals, makeChannels } from '../../testing/wasmViewGrowthHarness';

type ToasterProcessorLike = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
};

type ProcessorConstructor = new (...args: unknown[]) => ToasterProcessorLike;

const SAMPLE_RATE = 48000;
const FRAMES = 128;
const HIT_FRAME = FRAMES;
const RENDER_QUANTA = 156;

function renderHit(
    Processor: ProcessorConstructor,
    wasmModule: WebAssembly.Module,
    deviceState: unknown,
    velocity: number,
    configure?: (postMessage: (data: unknown) => void) => void
): Float32Array {
    vi.stubGlobal('currentFrame', 0);
    const processor = new Processor({ processorOptions: { wasmModule } });
    const onMessage = processor.port.onmessage;
    if (!onMessage) {
        throw new Error('Expected the Toaster worklet to handle port messages.');
    }
    const postMessage = (data: unknown): void => onMessage({ data });
    postMessage({ type: 'init' });
    expect(processor.port.postMessage).toHaveBeenCalledWith({ type: 'ready' });

    prepareOfflineToaster({ deviceId: 'fm-kick-offline', deviceState, port: { postMessage } as MessagePort });
    configure?.(postMessage);
    postMessage({ type: 'noteOn', pad: 0, velocity, note: 60, sampleFrame: HIT_FRAME });

    const outputs = makeChannels(2, FRAMES);
    expect(processor.process([], [outputs])).toBe(true);
    expect(outputs.every((channel) => channel.every((sample) => sample === 0))).toBe(true);

    const pcm = new Float32Array(RENDER_QUANTA * FRAMES);
    for (let quantum = 0; quantum < RENDER_QUANTA; quantum++) {
        vi.stubGlobal('currentFrame', HIT_FRAME + quantum * FRAMES);
        expect(processor.process([], [outputs])).toBe(true);
        pcm.set(outputs[0]!, quantum * FRAMES);
    }
    expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(pcm.every(Number.isFinite)).toBe(true);
    return pcm;
}

function peak(pcm: Float32Array): number {
    return pcm.reduce((maximum, sample) => Math.max(maximum, Math.abs(sample)), 0);
}

function bodyFrequency(pcm: Float32Array): number {
    const body = pcm.subarray(SAMPLE_RATE * 0.12, SAMPLE_RATE * 0.26);
    const crossings: number[] = [];
    for (let index = 1; index < body.length; index++) {
        if (body[index - 1]! <= 0 && body[index]! > 0) {
            crossings.push(index);
        }
    }
    expect(crossings.length).toBeGreaterThan(4);
    return (SAMPLE_RATE * (crossings.length - 1)) / (crossings.at(-1)! - crossings[0]!);
}

async function loadWorklet() {
    const wasmBytes = readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm'));
    const wasmModule = new WebAssembly.Module(wasmBytes);
    const { registry } = installWorkletGlobals<ToasterProcessorLike>();
    await import('../toasterProcessor');
    const Processor = registry.get('toaster-processor');
    if (!Processor) {
        throw new Error('Expected toaster-processor registration.');
    }

    return { Processor, wasmModule };
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

it('hydrates a Metallic Grain kit snapshot to pitched, unclipped PCM on a fresh shipped worklet', async () => {
    const { Processor, wasmModule } = await loadWorklet();
    const factoryState = getToasterPresetDeviceState('fm-metallic');
    if (factoryState === null) {
        throw new Error('Expected Metallic Grain factory device state.');
    }
    const snapshotState = structuredClone(factoryState);
    const factoryPcm = renderHit(Processor, wasmModule, factoryState, 100);
    const snapshotPcm = renderHit(Processor, wasmModule, snapshotState, 100);
    const loud = renderHit(Processor, wasmModule, snapshotState, 127);

    expect(snapshotPcm.every((sample, index) => sample === factoryPcm[index])).toBe(true);
    expect(bodyFrequency(snapshotPcm)).toBeGreaterThan(52);
    expect(bodyFrequency(snapshotPcm)).toBeLessThan(56);
    expect(peak(snapshotPcm)).toBeCloseTo(0.1026, 3);
    expect(peak(loud)).toBeCloseTo(0.1299, 3);
    expect(peak(loud)).toBeGreaterThan(peak(snapshotPcm) * 1.2);
    expect(projectToasterKitToNativePatch({ deviceState: snapshotState }).pad0_engine_type).toBe(36);
});

it('shapes a saved FM Kick depth around the center Tone in the shipped worklet', async () => {
    const { Processor, wasmModule } = await loadWorklet();
    const renderSnapshot = (tone: number, options: { percussionShaping?: true; amount?: number } = {}) => {
        const state = {
            version: 1,
            data: {
                kit: {
                    percussionShaping: options.percussionShaping,
                    reverbMix: 0,
                    delayMix: 0,
                    pads: [
                        {
                            engineType: 'fm-kick',
                            tone,
                            engineParams: options.amount === undefined ? {} : { mod_amount: options.amount },
                        },
                    ],
                },
            },
        };
        return renderHit(Processor, wasmModule, state, 100);
    };
    const samePcm = (actual: Float32Array, expected: Float32Array) =>
        actual.every((sample, index) => Object.is(sample, expected[index]));
    const dry = renderSnapshot(0);
    const legacyCenter = renderSnapshot(0.5, { amount: 2 });
    const full = renderSnapshot(1);
    const shaped = { percussionShaping: true, amount: 2 } as const;
    const center = renderSnapshot(0.5, shaped);

    expect(peak(dry)).toBeGreaterThan(0.1);
    expect(samePcm(center, dry)).toBe(false);
    expect(samePcm(center, full)).toBe(false);
    expect(samePcm(renderSnapshot(0, shaped), dry)).toBe(true);
    expect(samePcm(center, legacyCenter)).toBe(true);
    expect(samePcm(renderSnapshot(1, shaped), full)).toBe(true);
    expect(samePcm(renderSnapshot(0, { amount: 2 }), legacyCenter)).toBe(true);
    expect(samePcm(renderSnapshot(1, { amount: 2 }), legacyCenter)).toBe(true);
});

it('retains 808 playback for a saved pad named FM Kick and for missing kit state', async () => {
    const { Processor, wasmModule } = await loadWorklet();
    const legacyState = {
        version: 1,
        data: {
            kit: {
                name: 'Metallic Grain',
                masterGain: 0.73,
                pads: [{ name: 'FM Kick', engineType: 'kick-808', drive: 2 }],
            },
        },
    };
    const render808 = (state: unknown, masterGain: number) =>
        renderHit(Processor, wasmModule, state, 100, (postMessage) => {
            postMessage({ type: 'padParam', pad: 0, name: 'engine_type', value: 13 });
            postMessage({ type: 'param', name: 'master_gain', value: masterGain });
        });
    const legacy = renderHit(Processor, wasmModule, legacyState, 100);
    const legacyReference = render808(legacyState, 0.73);
    const missingState = renderHit(Processor, wasmModule, undefined, 100);
    const missingReference = render808(undefined, 1);
    const emptyState = renderHit(Processor, wasmModule, { version: 1, data: { kit: {} } }, 100);

    expect(peak(legacy)).toBeGreaterThan(0.1);
    expect(legacy.every((sample, index) => sample === legacyReference[index])).toBe(true);
    expect(peak(missingState)).toBeGreaterThan(0.1);
    expect(missingState.every((sample, index) => sample === missingReference[index])).toBe(true);
    expect(missingState.every((sample, index) => sample === emptyState[index])).toBe(true);
    expect(projectToasterKitToNativePatch({ deviceState: legacyState })).toMatchObject({
        pad0_engine_type: 13,
        master_gain: 0.73,
    });
    expect(projectToasterKitToNativePatch({ deviceState: undefined }).pad0_engine_type).toBe(13);
});
