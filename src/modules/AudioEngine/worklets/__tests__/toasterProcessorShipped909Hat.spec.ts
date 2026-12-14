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
const SAMPLE_RATE = 48_000;
const HIT_QUANTA = 112;
const RELEASE_QUANTUM = 12;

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

function snapshot(pad: number, engineType: 'hihat-909' | 'hihat-open', engineParams: Record<string, number> = {}) {
    const pads = Array.from({ length: pad + 1 }, (_, index) =>
        index === pad ? { engineType, engineParams, chokeGroup: 0, sendReverb: 0, sendDelay: 0 } : null
    );
    return { version: 1, data: { kit: { pads, reverbMix: 0, delayMix: 0 } } };
}

function createProjectedWorklet(deviceStates: readonly unknown[]) {
    vi.stubGlobal('currentFrame', 0);
    const processor = new Processor({ processorOptions: { wasmModule } });
    const onMessage = processor.port.onmessage;
    if (!onMessage) {
        throw new Error('Expected the Toaster worklet to handle port messages');
    }
    const postMessage = (data: unknown) => onMessage({ data });
    postMessage({ type: 'init' });
    expect(processor.port.postMessage).toHaveBeenCalledWith({ type: 'ready' });

    for (const deviceState of deviceStates) {
        prepareOfflineToaster({ deviceId: 'saved-909', deviceState, port: { postMessage } as MessagePort });
    }

    let frame = 0;
    function render(pad: number, releaseQuantum?: number) {
        const output = makeChannels(2, QUANTUM);
        const pcm = makeChannels(2, HIT_QUANTA * QUANTUM);
        for (let quantum = 0; quantum < HIT_QUANTA; quantum++) {
            vi.stubGlobal('currentFrame', frame);
            if (quantum === releaseQuantum) {
                postMessage({ type: 'noteOff', pad });
            }
            expect(processor.process([], [output])).toBe(true);
            for (const [index, channel] of pcm.entries()) {
                channel.set(output[index]!, quantum * QUANTUM);
            }
            frame += QUANTUM;
        }
        expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
        return pcm;
    }

    return { postMessage, render };
}

function renderHit(pad: number, deviceStates: readonly unknown[], releaseQuantum?: number) {
    const worklet = createProjectedWorklet(deviceStates);
    worklet.postMessage({ type: 'noteOn', pad, velocity: 100, note: 60 });
    try {
        return worklet.render(pad, releaseQuantum);
    } finally {
        worklet.postMessage({ type: 'dispose' });
    }
}

function rms(pcm: Float32Array, fromMs: number, toMs: number): number {
    const window = pcm.subarray((fromMs * SAMPLE_RATE) / 1000, (toMs * SAMPLE_RATE) / 1000);
    return Math.sqrt(window.reduce((energy, sample) => energy + sample * sample, 0) / window.length);
}

function largestSampleDelta(expected: Float32Array, actual: Float32Array): number {
    return expected.reduce((delta, sample, index) => Math.max(delta, Math.abs(sample - actual[index]!)), 0);
}

it.each([2, 3])('reuses pad %i without inheriting the previous hat articulation', (pad) => {
    const implicit = snapshot(pad, 'hihat-909');
    const explicitClosed = snapshot(pad, 'hihat-909', { open: 0 });
    const explicitOpen = snapshot(pad, 'hihat-909', { open: 1 });
    const namedOpen = snapshot(pad, 'hihat-open');
    const fresh = renderHit(pad, [implicit]);
    const reused = renderHit(pad, [namedOpen, implicit]);
    const closed = renderHit(pad, [namedOpen, explicitClosed]);
    const open = renderHit(pad, [implicit, explicitOpen]);
    const released = renderHit(pad, [implicit, explicitOpen], RELEASE_QUANTUM);
    const namedFresh = renderHit(pad, [namedOpen]);
    const namedReused = renderHit(pad, [implicit, namedOpen]);

    for (const [index, channel] of fresh.entries()) {
        expect(channel.every(Number.isFinite)).toBe(true);
        expect(rms(channel, 0, 8)).toBeGreaterThan(0.01);
        expect(rms(open[index]!, 90, 130)).toBeGreaterThan(4 * rms(channel, 90, 130));
        expect(rms(released[index]!, 90, 130)).toBeLessThan(0.1 * rms(open[index]!, 90, 130));
        expect(largestSampleDelta(channel, closed[index]!)).toBe(0);
        expect(largestSampleDelta(namedFresh[index]!, namedReused[index]!)).toBe(0);
        expect(largestSampleDelta(channel, reused[index]!)).toBe(0);
    }
});

it('keeps the base 909 articulation after a one-hit engine lock', () => {
    const pad = 3;
    const explicitOpen = snapshot(pad, 'hihat-909', { open: 1 });
    const namedOpen = snapshot(pad, 'hihat-open');
    const open909 = renderHit(pad, [explicitOpen]);
    const open808 = renderHit(pad, [namedOpen], RELEASE_QUANTUM);

    const worklet = createProjectedWorklet([explicitOpen]);
    try {
        worklet.postMessage({
            type: 'scheduledHit',
            pad,
            velocity: 100,
            note: 60,
            sampleFrame: 0,
            // A sound lock writes the wire slot for engine type (16)
            // with the engine ID for the named 808 hats (16).
            padParams: [{ id: 16, value: 16 }],
        });
        const locked = worklet.render(pad, RELEASE_QUANTUM);
        worklet.postMessage({ type: 'noteOn', pad, velocity: 100, note: 60 });
        const unlocked = worklet.render(pad);

        for (const [index, channel] of open909.entries()) {
            expect(rms(open808[index]!, 0, 8)).toBeGreaterThan(0.01);
            expect(largestSampleDelta(open808[index]!, locked[index]!)).toBe(0);
            expect(largestSampleDelta(channel, unlocked[index]!)).toBe(0);
        }
    } finally {
        worklet.postMessage({ type: 'dispose' });
    }
});
