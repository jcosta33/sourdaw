import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { installWorkletGlobals, makeChannels } from '../../testing/wasmViewGrowthHarness';

type ScoringProcessorLike = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

const FRAMES = 128;
const MEASURED_QUANTA = 4;
const wasmBytes = readFileSync(resolve(process.cwd(), 'public/wasm/scoring/scoring_bg.wasm'));
const wasmModule = new WebAssembly.Module(wasmBytes);

function installMallocCounter(): { count: () => number; reset: () => void } {
    const GenuineInstance = WebAssembly.Instance;
    let mallocCalls = 0;
    function CountingInstance(module: WebAssembly.Module, imports?: WebAssembly.Imports): WebAssembly.Instance {
        const actual = new GenuineInstance(module, imports);
        const actualMalloc = actual.exports.__wbindgen_malloc;
        if (typeof actualMalloc !== 'function') {
            throw new TypeError('Expected the shipped Scoring allocator export');
        }
        return {
            exports: {
                ...actual.exports,
                __wbindgen_malloc(size: number, alignment: number): number {
                    mallocCalls++;
                    return actualMalloc(size, alignment);
                },
            },
        };
    }
    const instrumentedWebAssembly = new Proxy(WebAssembly, {
        get(target, property, receiver) {
            return property === 'Instance' ? CountingInstance : Reflect.get(target, property, receiver);
        },
    });
    vi.stubGlobal('WebAssembly', instrumentedWebAssembly);
    return {
        count: () => mallocCalls,
        reset: () => {
            mallocCalls = 0;
        },
    };
}

function send(processor: ScoringProcessorLike, data: unknown): void {
    processor.port.onmessage?.({ data });
}

async function makeGuitarFixture() {
    const malloc = installMallocCounter();
    const { registry } = installWorkletGlobals<ScoringProcessorLike>();
    await import('../scoringProcessor');
    const Processor = registry.get('scoring-processor');
    if (!Processor) {
        throw new TypeError('Expected scoring-processor registration');
    }
    const processor = new Processor({ processorOptions: { wasmModule } });
    const sab = new SharedArrayBuffer(32 * Float32Array.BYTES_PER_ELEMENT);
    const view = new Float32Array(sab);
    const seq = new Int32Array(sab);
    send(processor, { type: 'init' });
    send(processor, { type: 'init-sab', sab, byteOffset: 0 });
    send(processor, { type: 'param', name: 'instrument', value: 0 });
    send(processor, { type: 'param', name: 'poly', value: 1 });
    const input = makeChannels(1, FRAMES);
    const output = makeChannels(2, FRAMES);
    let frame = 0;
    const feedTone = (frequency: number, quanta = 1125) => {
        for (let quantum = 0; quantum < quanta; quantum++) {
            for (let i = 0; i < FRAMES; i++) {
                input[0]![i] = 0.8 * Math.sin((2 * Math.PI * frequency * frame++) / 48000);
            }
            processor.process([input], [output]);
        }
    };
    return { processor, view, seq, input, output, feedTone, malloc };
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

describe('shipped ScoringProcessor input marshalling', () => {
    it('uses the committed WASM without allocator calls after warmup and preserves distinct channels', async () => {
        const malloc = installMallocCounter();
        const { registry } = installWorkletGlobals<ScoringProcessorLike>();
        await import('../scoringProcessor');
        const Processor = registry.get('scoring-processor');
        if (!Processor) {
            throw new TypeError('Expected scoring-processor registration');
        }
        const processor = new Processor({ processorOptions: { wasmModule } });
        send(processor, { type: 'init' });

        const input = makeChannels(2, FRAMES, (channel, frame) =>
            channel === 0 ? Math.sin(frame * 0.071) * 0.6 : Math.cos(frame * 0.043) * 0.35
        );
        const output = makeChannels(2, FRAMES);
        processor.process([input], [output]);
        malloc.reset();
        for (let quantum = 0; quantum < MEASURED_QUANTA; quantum++) {
            processor.process([input], [output]);
        }

        expect(processor.port.postMessage).toHaveBeenCalledWith({ type: 'ready' });
        expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
        expect(output[0]).toEqual(input[0]);
        expect(output[1]).toEqual(input[1]);
        expect(malloc.count()).toBe(0);
        send(processor, { type: 'bypass', bypassed: true });
        const bypassOutput = makeChannels(2, FRAMES);
        processor.process([input], [bypassOutput]);
        expect(bypassOutput[0]).toEqual(input[0]);
        expect(bypassOutput[1]).toEqual(input[1]);
        expect(malloc.count()).toBe(0);
    });

    it('runs the committed Scoring DSP without allocator calls after warmup', async () => {
        const malloc = installMallocCounter();
        const { registry } = installWorkletGlobals<ScoringProcessorLike>();
        await import('../scoringProcessor');
        const Processor = registry.get('scoring-processor');
        if (!Processor) {
            throw new TypeError('Expected scoring-processor registration');
        }
        const processor = new Processor({ processorOptions: { wasmModule } });
        send(processor, { type: 'init' });
        send(processor, { type: 'param', name: 'tone', value: 1 });
        send(processor, { type: 'param', name: 'mute', value: 1 });

        const input = makeChannels(2, FRAMES);
        const output = makeChannels(2, FRAMES);
        for (let quantum = 0; quantum < 8; quantum++) {
            processor.process([input], [output]);
        }
        malloc.reset();
        let outputEnergy = 0;
        for (let quantum = 0; quantum < MEASURED_QUANTA; quantum++) {
            processor.process([input], [output]);
            for (let frame = 0; frame < FRAMES; frame++) {
                outputEnergy += Math.abs(output[0]![frame]!);
            }
        }

        expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
        expect(outputEnergy).toBeGreaterThan(0.001);
        expect(output[0]).toEqual(output[1]);
        expect(malloc.count()).toBe(0);
    });
});

describe('shipped ScoringProcessor disconnected input', () => {
    it('clears the published reading once and reacquires after input returns', async () => {
        const { processor, view, seq, feedTone, malloc } = await makeGuitarFixture();
        feedTone(82.41);
        expect(view[0]).toBe(1);
        expect(view[7]).toBe(6);
        expect(view[8]).toBe(1);
        const before = Atomics.load(seq, 31);
        expect(before % 2).toBe(0);

        const silentOutput = makeChannels(2, FRAMES);
        malloc.reset();
        processor.process([[]], [silentOutput]);
        expect(view[0]).toBe(0);
        expect(view[7]).toBe(0);
        expect(Atomics.load(seq, 31)).toBe(before + 2);
        expect(silentOutput.every((channel) => channel.every((sample) => sample === 0))).toBe(true);
        for (let quantum = 0; quantum < 16; quantum++) {
            processor.process([[]], [silentOutput]);
        }
        expect(Atomics.load(seq, 31)).toBe(before + 2);
        expect(malloc.count()).toBe(0);
        feedTone(82.41);
        expect(view[0]).toBe(1);
        expect(view[7]).toBe(6);
        expect(view[8]).toBe(1);
        expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });
});

describe('shipped ScoringProcessor short reconnect', () => {
    it.each([1125, 1123])('does not republish a held note after one empty quantum (seed %i)', async (quanta) => {
        const { processor, view, seq, input, feedTone } = await makeGuitarFixture();
        feedTone(82.41, quanta);
        expect(view[0]).toBe(1);
        expect(view[7]).toBe(6);
        expect(view[8]).toBe(1);
        const output = makeChannels(2, FRAMES);
        const before = Atomics.load(seq, 31);
        processor.process([[]], [output]);
        expect(view[0]).toBe(0);
        expect(view[7]).toBe(0);
        expect(Atomics.load(seq, 31)).toBe(before + 2);
        input[0]!.fill(0);
        for (let quantum = 0; quantum < 4; quantum++) {
            const silentOutput = makeChannels(2, FRAMES);
            processor.process([input], [silentOutput]);
            expect(silentOutput.every((channel) => channel.every((sample) => sample === 0))).toBe(true);
            expect(Atomics.load(seq, 31) % 2).toBe(0);
            expect(view[0]).toBe(0);
            const polyCount = view[7];
            if (polyCount === undefined) {
                throw new Error('Missing Poly count telemetry slot');
            }
            if (polyCount > 0) {
                expect(view[8]).toBe(0);
            }
        }
        expect(Atomics.load(seq, 31)).toBeGreaterThan(before + 2);
        const frequency = quanta === 1125 ? 82.41 : 110;
        feedTone(frequency);
        expect(view[0]).toBe(1);
        expect(view[6]).toBe(quanta === 1125 ? 40 : 45);
    });
});

describe('shipped ScoringProcessor reset configuration', () => {
    it('retains tone, mute and reference settings across disconnect', async () => {
        const { processor, view, input, output, feedTone } = await makeGuitarFixture();
        send(processor, { type: 'param', name: 'reference', value: 432 });
        feedTone(108);
        expect(view[0]).toBe(1);
        expect(view[6]).toBe(45);
        const calibratedCents = view[2]!;
        expect(Number.isFinite(calibratedCents)).toBe(true);
        send(processor, { type: 'param', name: 'tone', value: 1 });
        send(processor, { type: 'param', name: 'mute', value: 1 });
        processor.process([input], [output]);
        const detached = makeChannels(2, FRAMES);
        processor.process([[]], [detached]);
        expect(detached.every((channel) => channel.every((sample) => sample === 0))).toBe(true);
        const distinct = makeChannels(2, FRAMES, (channel) => (channel === 0 ? 0.7 : -0.4));
        processor.process([distinct], [output]);
        expect(output[0]!.some((sample) => sample !== 0)).toBe(true);
        expect(output[0]).toEqual(output[1]);
        send(processor, { type: 'param', name: 'tone', value: 0 });
        send(processor, { type: 'param', name: 'mute', value: 0 });
        feedTone(108);
        expect(view[0]).toBe(1);
        expect(view[6]).toBe(45);
        expect(Number.isFinite(view[2])).toBe(true);
        expect(Math.abs(view[2]! - calibratedCents)).toBeLessThan(5);
    });
});

describe('shipped ScoringProcessor immediate alternate note', () => {
    it('does not publish the old note when a new note follows one empty quantum', async () => {
        const { processor, view, seq, feedTone } = await makeGuitarFixture();
        feedTone(82.41, 1123);
        expect(view[0]).toBe(1);
        expect(view[8]).toBe(1);
        processor.process([[]], [makeChannels(2, FRAMES)]);
        const generation = Atomics.load(seq, 31);
        const input = makeChannels(2, FRAMES, (channel, frame) => {
            const sample = 0.5 * Math.sin((2 * Math.PI * 110 * frame) / 48000);
            return channel === 0 ? sample : sample * 0.5;
        });
        const output = makeChannels(2, FRAMES);
        processor.process([input], [output]);
        expect(output[0]).toEqual(input[0]);
        expect(output[1]).toEqual(input[1]);
        expect(Atomics.load(seq, 31)).toBeGreaterThan(generation);
        expect(view[0]).toBe(0);
        const polyCount = view[7];
        if (polyCount === undefined) {
            throw new Error('Missing Poly count telemetry slot');
        }
        if (polyCount > 0) {
            expect(view[8]).toBe(0);
        }
        feedTone(110);
        expect(view[0]).toBe(1);
        expect(view[6]).toBe(45);
        expect(view[11]).toBe(1);
        expect(view[8]).toBe(0);
    });
});

describe('shipped ScoringProcessor silence comparator', () => {
    it('releases on connected silence and does not resurrect after detached silence', async () => {
        const { processor, view, input, output, feedTone, malloc } = await makeGuitarFixture();
        feedTone(82.41);
        expect(view[0]).toBe(1);
        expect(view[7]).toBe(6);
        expect(view[8]).toBe(1);
        input[0]!.fill(0);
        for (let quantum = 0; quantum < 4; quantum++) {
            processor.process([input], [output]);
        }
        expect(view[0]).toBe(1);
        for (let quantum = 4; quantum < 1125; quantum++) {
            processor.process([input], [output]);
        }
        expect(view[0]).toBe(0);
        expect(view[8]).toBe(0);
        expect(output[0]!.every((sample) => sample === 0)).toBe(true);

        feedTone(82.41);
        expect(view[0]).toBe(1);
        expect(view[8]).toBe(1);
        const silentOutput = makeChannels(2, FRAMES);
        malloc.reset();
        for (let quantum = 0; quantum < 900; quantum++) {
            processor.process([[]], [silentOutput]);
        }
        expect(malloc.count()).toBe(0);
        input[0]!.fill(0);
        for (let quantum = 0; quantum < 4; quantum++) {
            processor.process([input], [output]);
        }
        expect(view[0]).toBe(0);
        expect(view[8]).toBe(0);
        feedTone(110);
        expect(view[0]).toBe(1);
        expect(view[6]).toBe(45);
        expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });
});
