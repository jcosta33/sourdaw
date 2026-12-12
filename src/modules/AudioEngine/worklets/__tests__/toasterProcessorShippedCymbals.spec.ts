import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

import { getToasterPresetDeviceState, prepareOfflineToaster } from '#/modules/Toaster/useCases';

import { installWorkletGlobals, makeChannels } from '../../testing/wasmViewGrowthHarness';

type ToasterProcessorLike = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
};

type ProcessorConstructor = new (...args: unknown[]) => ToasterProcessorLike;

const FRAMES = 128;
const SAMPLES_PER_MS = 48;
const HIT_FRAME = FRAMES;
const QUANTA_AFTER_HIT = 12;
const CRASH_PAD = 9;
const RIDE_PAD = 10;

function renderHit(Processor: ProcessorConstructor, wasmModule: WebAssembly.Module, deviceState: unknown, pad: number) {
    vi.stubGlobal('currentFrame', 0);
    const processor = new Processor({ processorOptions: { wasmModule } });
    const onMessage = processor.port.onmessage;
    if (!onMessage) {
        throw new Error('Expected the Toaster worklet to handle port messages');
    }
    const postMessage = (data: unknown): void => onMessage({ data });
    postMessage({ type: 'init' });
    expect(processor.port.postMessage).toHaveBeenCalledWith({ type: 'ready' });

    prepareOfflineToaster({
        deviceId: 'blank-flour',
        deviceState,
        port: { postMessage } as MessagePort,
    });
    postMessage({ type: 'noteOn', pad, velocity: 100, note: 60, sampleFrame: HIT_FRAME });

    const outputs = makeChannels(2, FRAMES);
    expect(processor.process([], [outputs])).toBe(true);
    expect(outputs.every((channel) => channel.every((sample) => sample === 0))).toBe(true);

    const pcm = makeChannels(2, QUANTA_AFTER_HIT * FRAMES);
    for (let quantum = 0; quantum < QUANTA_AFTER_HIT; quantum++) {
        vi.stubGlobal('currentFrame', HIT_FRAME + quantum * FRAMES);
        expect(processor.process([], [outputs])).toBe(true);
        for (const [index, channel] of pcm.entries()) {
            channel.set(outputs[index]!, quantum * FRAMES);
        }
    }
    expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    return pcm;
}

function rms(pcm: Float32Array, startMs: number, endMs: number): number {
    const window = pcm.subarray(startMs * SAMPLES_PER_MS, endMs * SAMPLES_PER_MS);
    return Math.sqrt(window.reduce((energy, sample) => energy + sample * sample, 0) / window.length);
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

it('renders different ride and crash envelopes from a persisted factory kit through shipped WASM', async () => {
    const wasmBytes = readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm'));
    const wasmModule = new WebAssembly.Module(wasmBytes);
    const { registry } = installWorkletGlobals<ToasterProcessorLike>();
    await import('../toasterProcessor');
    const Processor = registry.get('toaster-processor');
    if (!Processor) {
        throw new Error('Expected toaster-processor registration');
    }

    const factoryState = getToasterPresetDeviceState('init');
    if (factoryState === null) {
        throw new Error('Expected a saved Blank Flour kit');
    }
    const restoredState: unknown = JSON.parse(JSON.stringify(factoryState));
    const crash = renderHit(Processor, wasmModule, restoredState, CRASH_PAD);
    const ride = renderHit(Processor, wasmModule, restoredState, RIDE_PAD);
    const legacyCrash = renderHit(Processor, wasmModule, null, CRASH_PAD);
    const legacyRide = renderHit(Processor, wasmModule, null, RIDE_PAD);

    for (const [index, crashChannel] of crash.entries()) {
        const rideChannel = ride[index]!;
        for (const channel of [crashChannel, rideChannel, legacyCrash[index]!, legacyRide[index]!]) {
            expect(channel.every(Number.isFinite)).toBe(true);
            expect(rms(channel, 0, 3)).toBeGreaterThan(0.04);
        }

        // A gain change alone cannot reverse whether the sound falls after the
        // stick attack or grows into its early wash.
        expect(rms(rideChannel, 12, 32) / rms(rideChannel, 0, 3)).toBeLessThan(0.85);
        expect(rms(crashChannel, 12, 32) / rms(crashChannel, 0, 3)).toBeGreaterThan(1.4);
        expect(legacyCrash[index]).toEqual(legacyRide[index]);
    }
});
