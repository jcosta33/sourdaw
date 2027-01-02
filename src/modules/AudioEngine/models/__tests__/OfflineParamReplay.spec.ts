/**
 * The worklet and the offline latency capture both write a Knead `param`
 * message through `applyKneadParam`, and the processor forwards the message's
 * value unchecked. A non-finite value must never reach the engine, where it
 * poisons the glide state and every block after it (#7673).
 */

import { beforeAll, describe, expect, it, vi } from 'vitest';

import { shippedWasmModule } from '../../testing/shippedWasmModules';
import { type KneadInstance } from '../../wasm/daw_dsp.js';
import { applyKneadParam, listOfflineReplayedParameters } from '../OfflineParamReplay';

const SAMPLE_RATE = 48_000;
const BLOCK_FRAMES = 128;
const BLOCKS = 300;

let wasmModule: WebAssembly.Module;

beforeAll(() => {
    wasmModule = shippedWasmModule('/wasm/daw-dsp/daw_dsp_bg.wasm');
});

type Rendered = { output: Float32Array; nonFiniteFlushes: number };

/** Writes `writes` through the replay function, then renders a voiced tone block by block. */
async function render(writes: readonly number[]): Promise<Rendered> {
    vi.resetModules();
    const glue = await import('../../wasm/daw_dsp.js');
    const memory = glue.initSync({ module: wasmModule }).memory;
    const engine: KneadInstance = new glue.KneadInstance(SAMPLE_RATE);
    try {
        for (const value of writes) {
            applyKneadParam(engine, 'shift_semitones', value);
        }
        const output = new Float32Array(BLOCKS * BLOCK_FRAMES);
        for (let block = 0; block < BLOCKS; block += 1) {
            const left = new Float32Array(memory.buffer, engine.get_input_left_ptr(), BLOCK_FRAMES);
            const right = new Float32Array(memory.buffer, engine.get_input_right_ptr(), BLOCK_FRAMES);
            for (let frame = 0; frame < BLOCK_FRAMES; frame += 1) {
                const tone = 0.5 * Math.sin((2 * Math.PI * 220 * (block * BLOCK_FRAMES + frame)) / SAMPLE_RATE);
                left[frame] = tone;
                right[frame] = tone;
            }
            const outPtr = engine.process(BLOCK_FRAMES);
            output.set(new Float32Array(memory.buffer, outPtr, BLOCK_FRAMES), block * BLOCK_FRAMES);
        }
        return { output, nonFiniteFlushes: engine.get_nan_flush_count() };
    } finally {
        engine.free();
    }
}

describe('listOfflineReplayedParameters', () => {
    it.each(['proof', 'Proof', 'PROOF'])(
        'strips ab_bypass for %s offline replay while keeping other parameters',
        (deviceType) => {
            expect(listOfflineReplayedParameters(deviceType, { ab_bypass: 1, lim_lookahead: 10 })).toEqual([
                ['lim_lookahead', 10],
            ]);
        }
    );

    it('keeps ab_bypass for non-Proof device types', () => {
        expect(listOfflineReplayedParameters('gluten', { ab_bypass: 1, threshold: -12 })).toEqual([
            ['ab_bypass', 1],
            ['threshold', -12],
        ]);
    });
});

describe('applyKneadParam', () => {
    it('ignores a non-finite shift, leaving the engine as if it was never sent', async () => {
        const reference = await render([7]);
        expect(reference.output.some((sample) => sample !== 0)).toBe(true);
        for (const poison of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
            const poisoned = await render([7, poison]);
            expect(poisoned.nonFiniteFlushes).toBe(0);
            expect(poisoned.output).toEqual(reference.output);
        }
    });

    it('writes a finite shift to the engine and no other parameter name', () => {
        const engine = { set_shift_semitones: vi.fn() };
        applyKneadParam(engine, 'shift_semitones', -3.5);
        applyKneadParam(engine, 'retune_speed_ms', 40);
        expect(engine.set_shift_semitones.mock.calls).toEqual([[-3.5]]);
    });
});
