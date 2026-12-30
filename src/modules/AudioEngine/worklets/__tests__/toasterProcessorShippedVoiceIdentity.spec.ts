import { readFileSync } from 'node:fs';

import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { prepareOfflineToaster } from '#/modules/Toaster/useCases';

import { installWorkletGlobals, makeChannels } from '../../testing/wasmViewGrowthHarness';

type ToasterProcessorLike = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
};

type ProcessorConstructor = new (...args: unknown[]) => ToasterProcessorLike;

const QUANTUM = 128;
const PAD = 3;

let Processor: ProcessorConstructor;
let wasmModule: WebAssembly.Module;

beforeAll(async () => {
    wasmModule = new WebAssembly.Module(readFileSync('public/wasm/daw-dsp/daw_dsp_bg.wasm'));
    const { registry } = installWorkletGlobals<ToasterProcessorLike>();
    await import('../toasterProcessor');
    const registered = registry.get('toaster-processor');
    if (!registered) {
        throw new Error('Expected toaster-processor registration');
    }
    Processor = registered;
});

afterAll(() => {
    vi.unstubAllGlobals();
});

function openHatSnapshot() {
    const pads = Array.from({ length: PAD + 1 }, (_, index) => {
        if (index === PAD) {
            return { engineType: 'hihat-open', engineParams: {}, chokeGroup: 0, sendReverb: 0, sendDelay: 0 };
        }
        return null;
    });
    return { version: 1, data: { kit: { pads, reverbMix: 0, delayMix: 0 } } };
}

function createWorklet() {
    let frame = 0;
    vi.stubGlobal('currentFrame', frame);
    const processor = new Processor({ processorOptions: { wasmModule } });
    const onMessage = processor.port.onmessage;
    if (!onMessage) {
        throw new Error('Expected the Toaster worklet to handle port messages');
    }
    const postMessage = (data: unknown) => onMessage({ data });
    postMessage({ type: 'init' });
    expect(processor.port.postMessage).toHaveBeenCalledWith({ type: 'ready' });
    prepareOfflineToaster({
        deviceId: 'saved-toaster',
        deviceState: openHatSnapshot(),
        port: { postMessage } as MessagePort,
    });

    return {
        postMessage,
        render(quanta: number) {
            const left = new Float32Array(quanta * QUANTUM);
            const right = new Float32Array(quanta * QUANTUM);
            for (let quantum = 0; quantum < quanta; quantum++) {
                vi.stubGlobal('currentFrame', frame);
                const output = makeChannels(2, QUANTUM);
                expect(processor.process([], [output])).toBe(true);
                left.set(output[0]!, quantum * QUANTUM);
                right.set(output[1]!, quantum * QUANTUM);
                frame += QUANTUM;
            }
            expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
            return { left, right };
        },
    };
}

function rms(samples: Float32Array): number {
    return Math.sqrt(samples.reduce((energy, sample) => energy + sample * sample, 0) / samples.length);
}

function largestDelta(expected: Float32Array, actual: Float32Array): number {
    return expected.reduce((delta, sample, index) => Math.max(delta, Math.abs(sample - actual[index]!)), 0);
}

it('releases one source-owned voice and leaves the other source sounding on the same pad and channel', () => {
    const control = createWorklet();
    const scoped = createWorklet();
    try {
        control.postMessage({ type: 'noteOn', pad: PAD, velocity: 60, note: 60, channel: 2, voiceId: 202 });
        scoped.postMessage({ type: 'noteOn', pad: PAD, velocity: 100, note: 60, channel: 2, voiceId: 101 });
        scoped.postMessage({ type: 'noteOn', pad: PAD, velocity: 60, note: 60, channel: 2, voiceId: 202 });

        const controlOpening = control.render(4);
        const scopedOpening = scoped.render(4);
        expect(rms(controlOpening.left)).toBeGreaterThan(0.001);
        expect(rms(scopedOpening.left)).toBeGreaterThan(rms(controlOpening.left) * 1.5);

        scoped.postMessage({ type: 'noteOff', pad: PAD, channel: 2, voiceId: 101 });
        // A released voice fades before it retires. Let both worklets pass that
        // fade window, then compare the surviving voice they sustain.
        control.render(12);
        scoped.render(12);
        const controlSustaining = control.render(12);
        const afterOneRelease = scoped.render(12);
        expect(rms(afterOneRelease.left)).toBeGreaterThan(0.001);
        expect(largestDelta(controlSustaining.left, afterOneRelease.left)).toBeLessThan(1e-6);
        expect(largestDelta(controlSustaining.right, afterOneRelease.right)).toBeLessThan(1e-6);

        scoped.postMessage({ type: 'noteOff', pad: PAD, channel: 2, voiceId: 202 });
        // The last release fades before the worklet retires it. Measure silence
        // only after that intentional tail has passed.
        scoped.render(12);
        const afterAllReleases = scoped.render(12);
        expect(rms(afterAllReleases.left)).toBeLessThan(1e-6);
        expect(rms(afterAllReleases.right)).toBeLessThan(1e-6);
    } finally {
        control.postMessage({ type: 'dispose' });
        scoped.postMessage({ type: 'dispose' });
    }
});
