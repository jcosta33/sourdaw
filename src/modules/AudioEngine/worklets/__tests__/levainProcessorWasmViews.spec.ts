import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
    RealFloat32Array,
    createGrowableMemory,
    createViewCounter,
    growAndSeedRamps,
    installWorkletGlobals,
    makeChannels,
    measureWasmViewAllocations,
    ramp,
    resetGrowableMemory,
} from '../../testing/wasmViewGrowthHarness';

// Levain WASM-view lifecycle (audit RT-1 / RT-7): two output views revalidated
// against a post-process() re-read of the live buffer (sample-instrument synth —
// no audio inputs).

type LevainProcessorLike = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

const { registry } = installWorkletGlobals<LevainProcessorLike>();

const HEAP_BYTES = 64 * 1024;
const OUT_LEFT_PTR = 256;
const OUT_RIGHT_PTR = 4096;
const FRAMES = 128;
const GROWN_LEFT_BASE = 1120;
const GROWN_RIGHT_BASE = 720;

const memory = createGrowableMemory(HEAP_BYTES);
let growOnNextProcess = false;
let growOnSecondSpan = false;

function seedGrownBuffer(): void {
    growAndSeedRamps(memory, HEAP_BYTES, [
        { ptr: OUT_LEFT_PTR, length: FRAMES, base: GROWN_LEFT_BASE },
        { ptr: OUT_RIGHT_PTR, length: FRAMES, base: GROWN_RIGHT_BASE },
    ]);
}

class LevainInstanceMock {
    spanIndex = 0;

    begin_render_quantum(): boolean {
        this.spanIndex = 0;
        return true;
    }
    process_render_span(frames: number): number {
        this.spanIndex++;
        if (growOnSecondSpan && this.spanIndex === 2) {
            seedGrownBuffer();
        }
        const left = new RealFloat32Array(memory.buffer, OUT_LEFT_PTR, frames);
        const right = new RealFloat32Array(memory.buffer, OUT_RIGHT_PTR, frames);
        for (let frame = 0; frame < frames; frame++) {
            left[frame] = this.spanIndex * GROWN_LEFT_BASE + frame;
            right[frame] = this.spanIndex * GROWN_RIGHT_BASE + frame;
        }
        return OUT_LEFT_PTR;
    }
    note_on(): void {}
    note_off(): void {}
    all_notes_off(): void {}
    set_param(): void {}
    handle_cc(): void {}
    process(): number {
        if (growOnNextProcess) {
            growOnNextProcess = false;
            seedGrownBuffer();
        }
        return OUT_LEFT_PTR;
    }
    get_right_ptr(): number {
        return OUT_RIGHT_PTR;
    }
}

vi.mock('../../wasm/daw_dsp.js', () => ({
    initSync: vi.fn(() => ({ memory })),
    LevainInstance: LevainInstanceMock,
}));

const MINIMAL_WASM_MODULE = new WebAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));

async function loadProcessor(): Promise<LevainProcessorLike> {
    await import('../levainProcessor');
    const Ctor = registry.get('levain-processor');
    if (!Ctor) {
        throw new Error('levain-processor was not registered');
    }
    return new Ctor({ processorOptions: { wasmModule: MINIMAL_WASM_MODULE } });
}

function send(proc: LevainProcessorLike, data: unknown): void {
    proc.port.onmessage?.({ data });
}

function makeBlock(): { inputs: Float32Array[][]; outputs: Float32Array[][] } {
    const output = makeChannels(2, FRAMES);
    return { inputs: [], outputs: [output] };
}

describe('LevainProcessor WASM-view lifecycle (audit RT-1 / RT-7)', () => {
    beforeEach(() => {
        resetGrowableMemory(memory, HEAP_BYTES);
        growOnNextProcess = false;
        growOnSecondSpan = false;
        vi.stubGlobal('currentFrame', 0);
    });

    it('allocates no WASM-memory view across steady-state process() blocks once warmed up', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        const warmup = makeBlock();
        proc.process(warmup.inputs, warmup.outputs);

        const counter = createViewCounter(memory);
        const allocations = measureWasmViewAllocations(counter, () => {
            for (let block = 0; block < 16; block++) {
                const { inputs, outputs } = makeBlock();
                proc.process(inputs, outputs);
            }
        });

        expect(allocations).toBe(0);
    });

    it('maps output views over the new buffer when memory.grow() happens inside process()', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        const warmup = makeBlock();
        proc.process(warmup.inputs, warmup.outputs);

        growOnNextProcess = true;
        const { inputs, outputs } = makeBlock();
        proc.process(inputs, outputs);

        expect(proc.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
        const out0 = Array.from(outputs[0]![0]!);
        expect(out0.some((sample) => Number.isNaN(sample))).toBe(false);
        expect(out0).toEqual(ramp(FRAMES, GROWN_LEFT_BASE));
        expect(Array.from(outputs[0]![1]!)).toEqual(ramp(FRAMES, GROWN_RIGHT_BASE));
    });

    it('copies both span prefixes before reusing the buffers, remapping only after growth', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init', wasmModule: MINIMAL_WASM_MODULE });

        const warmup = makeBlock();
        proc.process(warmup.inputs, warmup.outputs);

        const firstOffset = 37;
        const secondOffset = 92;
        send(proc, { type: 'cc', cc: 7, value: 40, sampleFrame: FRAMES + firstOffset });
        send(proc, { type: 'cc', cc: 7, value: 90, sampleFrame: FRAMES + secondOffset });
        growOnSecondSpan = true;
        const output = makeBlock();
        const counter = createViewCounter(memory);
        const allocations = measureWasmViewAllocations(counter, () => {
            proc.process(output.inputs, output.outputs);
        });

        expect(proc.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
        expect(allocations).toBe(2);
        for (const [channel, base] of [GROWN_LEFT_BASE, GROWN_RIGHT_BASE].entries()) {
            expect(Array.from(output.outputs[0]![channel]!)).toEqual([
                ...ramp(firstOffset, base),
                ...ramp(secondOffset - firstOffset, 2 * base),
                ...ramp(FRAMES - secondOffset, 3 * base),
            ]);
        }
    });
});
