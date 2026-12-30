import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

import { createGlutenRuntimeParameterIds } from '../../models/GlutenRuntimeControl';
import { installWorkletGlobals, makeChannels } from '../../testing/wasmViewGrowthHarness';

type GlutenProcessor = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

const SAMPLE_RATE = 48_000;
const FRAMES = 128;
const QUANTA = 100;

function send(processor: GlutenProcessor, data: unknown): void {
    if (!processor.port.onmessage) {
        throw new Error('Expected the Gluten worklet message handler.');
    }
    processor.port.onmessage({ data });
}

function render(
    Processor: new (...args: unknown[]) => GlutenProcessor,
    wasmModule: WebAssembly.Module,
    external: boolean,
    keyLevel: number
): Float32Array {
    vi.stubGlobal('currentFrame', 0);
    const processor = new Processor({ processorOptions: { wasmModule } });
    send(processor, { type: 'init' });
    expect(processor.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'ready' }));
    send(processor, {
        schemaVersion: 1,
        command: 'initialize-fallback-control',
        target: {
            trackId: 'track-1',
            deviceId: 'gluten-1',
            deviceType: 'gluten',
            parameterIds: createGlutenRuntimeParameterIds(),
        },
        correlation: { workletGeneration: 1 },
    });

    const parameters = [
        ['threshold', -24],
        ['ratio', 8],
        ['attack', 0.1],
        ['release', 50],
        ['autoMakeup', 0],
        ['lookahead', 0],
        ['mix', 1],
        ['extSidechain', Number(external)],
    ] as const;
    for (const [index, [parameterId, value]] of parameters.entries()) {
        send(processor, {
            schemaVersion: 1,
            command: 'set-fallback-param',
            target: { trackId: 'track-1', deviceId: 'gluten-1', deviceType: 'gluten', parameterId },
            value,
            correlation: { workletGeneration: 1, controlSequence: index + 1 },
            scheduling: { targetFrame: null, deadlineFrame: null },
        });
    }

    const tail = new Float32Array(FRAMES * 20);
    const output = makeChannels(2, FRAMES);
    for (let quantum = 0; quantum < QUANTA; quantum++) {
        const frameStart = quantum * FRAMES;
        vi.stubGlobal('currentFrame', frameStart);
        const program = makeChannels(2, FRAMES);
        const key = makeChannels(2, FRAMES);
        for (let frame = 0; frame < FRAMES; frame++) {
            const time = (frameStart + frame) / SAMPLE_RATE;
            program[0]![frame] = 0.12 * Math.sin(2 * Math.PI * 440 * time);
            program[1]![frame] = 0.09 * Math.sin(2 * Math.PI * 330 * time);
            const keySample = keyLevel * Math.sin(2 * Math.PI * 120 * time);
            key[0]![frame] = keySample;
            key[1]![frame] = keySample;
        }
        expect(processor.process([program, key], [output])).toBe(true);
        if (quantum >= QUANTA - 20) {
            tail.set(output[0]!, (quantum - (QUANTA - 20)) * FRAMES);
        }
    }
    expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    return tail;
}

function rms(pcm: Float32Array): number {
    return Math.sqrt(pcm.reduce((sum, sample) => sum + sample * sample, 0) / pcm.length);
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

it('uses the independent key only when external detection is enabled in the shipped Gluten worklet', async () => {
    const bytes = readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm'));
    const wasmModule = new WebAssembly.Module(bytes);
    const { registry } = installWorkletGlobals<GlutenProcessor>();
    await import('../glutenProcessor');
    const Processor = registry.get('gluten-processor');
    if (!Processor) {
        throw new Error('Expected the shipped Gluten processor to register.');
    }

    const internalQuietKey = render(Processor, wasmModule, false, 0);
    const internalLoudKey = render(Processor, wasmModule, false, 0.8);
    const externalQuietKey = render(Processor, wasmModule, true, 0);
    const externalLoudKey = render(Processor, wasmModule, true, 0.8);

    for (const pcm of [internalQuietKey, internalLoudKey, externalQuietKey, externalLoudKey]) {
        expect(pcm.every(Number.isFinite)).toBe(true);
    }
    expect(internalLoudKey).toEqual(internalQuietKey);
    expect(rms(internalQuietKey)).toBeGreaterThan(0.001);
    expect(rms(externalQuietKey)).toBeGreaterThan(0.001);
    expect(rms(externalLoudKey)).toBeLessThan(rms(externalQuietKey) * 0.6);
});
