import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { getToasterPresetDeviceState, prepareOfflineToaster } from '#/modules/Toaster/useCases';

import { installWorkletGlobals } from '../../testing/wasmViewGrowthHarness';

type Stereo = [Float32Array, Float32Array];

type ToasterProcessorLike = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
};

type ProcessorConstructor = new (...args: unknown[]) => ToasterProcessorLike;

type RenderOptions = {
    pads: readonly number[];
    velocity?: number;
    routeDryPads?: boolean;
    muteEffects?: boolean;
};

const QUANTUM = 128;
const FEATURED_PADS = [0, 1, 2, 3, 4, 5];
const wasm = new WebAssembly.Module(readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm')));
const factoryState = getToasterPresetDeviceState('fm-metallic');

async function loadProcessor(rate: number) {
    const { registry } = installWorkletGlobals<ToasterProcessorLike>();
    vi.stubGlobal('sampleRate', rate);
    await import('../toasterProcessor');
    const Processor = registry.get('toaster-processor');
    if (!Processor) {
        throw new Error('Expected toaster-processor registration.');
    }
    return Processor;
}

function stereo(frames: number): Stereo {
    return [new Float32Array(frames), new Float32Array(frames)];
}

function render(
    Processor: ProcessorConstructor,
    rate: number,
    { pads, velocity = 127, routeDryPads = false, muteEffects = false }: RenderOptions
): Stereo[] {
    vi.stubGlobal('currentFrame', 0);
    const processor = new Processor({ processorOptions: { wasmModule: wasm } });
    const onMessage = processor.port.onmessage;
    if (!onMessage || factoryState === null) {
        throw new Error('Expected the Toaster worklet port and Metallic Grain preset.');
    }

    const postMessage = (data: unknown): void => onMessage({ data });
    postMessage({ type: 'init' });
    expect(processor.port.postMessage).toHaveBeenCalledWith({ type: 'ready' });

    try {
        prepareOfflineToaster({
            deviceId: 'metallic-grain',
            deviceState: factoryState,
            port: { postMessage } as MessagePort,
        });
        if (muteEffects) {
            postMessage({ type: 'param', name: 'reverb_mix', value: 0 });
            postMessage({ type: 'param', name: 'delay_mix', value: 0 });
        }
        for (const pad of pads) {
            if (routeDryPads) {
                postMessage({ type: 'padDryRouted', pad, routed: true });
            }
            postMessage({ type: 'noteOn', pad, velocity, note: 60, sampleFrame: 0 });
        }

        const frames = Math.ceil((0.35 * rate) / QUANTUM) * QUANTUM;
        const outputCount = routeDryPads ? FEATURED_PADS.length + 1 : 1;
        const outputs = Array.from({ length: outputCount }, () => stereo(QUANTUM));
        const pcm = Array.from({ length: outputCount }, () => stereo(frames));
        for (let frame = 0; frame < frames; frame += QUANTUM) {
            vi.stubGlobal('currentFrame', frame);
            expect(processor.process([], outputs)).toBe(true);
            for (const [index, [left, right]] of outputs.entries()) {
                pcm[index]![0].set(left, frame);
                pcm[index]![1].set(right, frame);
            }
        }
        expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
        expect(pcm.every((pair) => pair.every((channel) => channel.every(Number.isFinite)))).toBe(true);
        return pcm;
    } finally {
        postMessage({ type: 'dispose' });
    }
}

function peak(pair: Stereo): number {
    return Math.max(...pair.map((channel) => channel.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0)));
}

function rms([left, right]: Stereo): number {
    const power = left.reduce((sum, sample, frame) => sum + sample ** 2 + right[frame]! ** 2, 0);
    return Math.sqrt(power / (2 * left.length));
}

function sumOutputs(outputs: Stereo[]): Stereo {
    const result = stereo(outputs[0]![0].length);
    for (const [left, right] of outputs) {
        for (let frame = 0; frame < left.length; frame++) {
            result[0][frame] = result[0][frame]! + left[frame]!;
            result[1][frame] = result[1][frame]! + right[frame]!;
        }
    }
    return result;
}

function peakDifference(left: Stereo, right: Stereo): number {
    return peak([
        left[0].map((sample, frame) => sample - right[0][frame]!),
        left[1].map((sample, frame) => sample - right[1][frame]!),
    ]);
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

describe.each([44_100, 48_000, 96_000])('Metallic Grain shipped PCM at %d Hz', (rate) => {
    it('keeps a simultaneous full-velocity hit below full scale through the parent and routed outputs', async () => {
        const Processor = await loadProcessor(rate);
        const [parent] = render(Processor, rate, { pads: FEATURED_PADS });
        const [parentDry] = render(Processor, rate, { pads: FEATURED_PADS, muteEffects: true });
        const routed = render(Processor, rate, { pads: FEATURED_PADS, routeDryPads: true });
        const routedDry = render(Processor, rate, { pads: FEATURED_PADS, routeDryPads: true, muteEffects: true });

        expect(peak(parent!)).toBeGreaterThan(0.8);
        expect(peak(parent!)).toBeLessThan(0.9);
        expect(peak(parentDry!)).toBeGreaterThan(0.8);
        expect(peak(parentDry!)).toBeLessThan(0.9);
        expect(peak(routed[0]!)).toBeGreaterThan(0.001);
        expect(peak(routedDry[0]!)).toBe(0);
        for (const [index, tap] of routed.slice(1).entries()) {
            expect(peak(tap)).toBeGreaterThan(0.02);
            expect(peakDifference(tap, routedDry[index + 1]!)).toBe(0);
        }
        const recombined = sumOutputs(routed);
        const recombinedDry = sumOutputs(routedDry);
        expect(peakDifference(recombined, parent!)).toBeLessThan(1e-6);
        expect(peakDifference(recombinedDry, parentDry!)).toBeLessThan(1e-6);
        expect(peak(recombined)).toBeLessThan(0.9);
        expect(peak(recombinedDry)).toBeLessThan(0.9);
    });

    it('retains the six individual pads’ velocity progression', async () => {
        const Processor = await loadProcessor(rate);
        for (const pad of FEATURED_PADS) {
            const [low, middle, high] = [35, 100, 127].map((velocity) =>
                rms(render(Processor, rate, { pads: [pad], velocity })[0]!)
            );
            expect(low).toBeGreaterThan(0.005);
            expect(middle).toBeGreaterThan(low! * 2);
            expect(high).toBeGreaterThan(middle! * 1.1);
        }
    });
});
