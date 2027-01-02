import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { GlutenInstance, initSync } from '../../../../../public/wasm/daw-dsp/daw_dsp.js';
import { linkedDeviceParameterValues } from '../LinkedParametersByDeviceType';

const SAMPLE_RATE = 48_000;
const BLOCK = 128;
const BLOCKS = 200;

let wasmMemory: WebAssembly.Memory;

beforeAll(() => {
    const bytes = readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm'));
    wasmMemory = initSync({ module: new WebAssembly.Module(bytes) }).memory;
});

/** The shipped engine's output for a loud tone, after `writes` in order. */
function render(writes: readonly (readonly [string, number])[]): number[] {
    const engine = new GlutenInstance(SAMPLE_RATE);
    for (const [name, value] of writes) {
        engine.set_param(name, value);
    }

    const rendered: number[] = [];
    for (let block = 0; block < BLOCKS; block++) {
        const left = new Float32Array(wasmMemory.buffer, engine.get_input_left_ptr(), BLOCK);
        const right = new Float32Array(wasmMemory.buffer, engine.get_input_right_ptr(), BLOCK);
        for (let frame = 0; frame < BLOCK; frame++) {
            left[frame] = 0.95 * Math.sin((2 * Math.PI * 1000 * (block * BLOCK + frame)) / SAMPLE_RATE);
            right[frame] = left[frame]!;
        }
        const output = engine.process(BLOCK);
        rendered.push(...new Float32Array(wasmMemory.buffer, output, BLOCK));
    }

    engine.free();
    return rendered;
}

function largestDifference(left: readonly number[], right: readonly number[]): number {
    return left.reduce((largest, sample, index) => Math.max(largest, Math.abs(sample - right[index]!)), 0);
}

describe('linkedDeviceParameterValues', () => {
    const cases = ['VCA', 'Opto', 'FET', 'Diode'].flatMap((name, topology) =>
        [0, 25, 50, 90, 100].map((amount) => ({ name, topology, amount }))
    );

    it.each(cases)('gives what the shipped $name engine derives from Amount $amount', ({ topology, amount }) => {
        // An open range, so neither threshold nor ratio is hidden behind the reduction cap.
        const setup: [string, number][] = [
            ['topology', topology],
            ['range', 60],
        ];
        const linked = Object.entries(linkedDeviceParameterValues('gluten', 'amount', amount));

        expect(linked.map(([name]) => name)).toEqual(['threshold', 'ratio']);
        expect(largestDifference(render([...setup, ['amount', amount]]), render([...setup, ...linked]))).toBeLessThan(
            1e-5
        );
    });

    it.each([
        { type: 0, character: 0 },
        { type: 1, character: 0.003 },
        { type: 2, character: 0.008 },
    ])('gives the Color the shipped engine derives from VCA type $type', ({ type, character }) => {
        const setup: [string, number][] = [
            ['topology', 0],
            ['range', 60],
        ];
        const linked = linkedDeviceParameterValues('gluten', 'vcaType', type);

        expect(linked).toEqual({ vcaCharacter: character });
        const linkedWrites = Object.entries(linked).map(
            ([name, value]) =>
                [name.replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`), value] as [string, number]
        );
        expect(
            largestDifference(render([...setup, ['vca_type', type]]), render([...setup, ...linkedWrites]))
        ).toBeLessThan(1e-5);
    });

    it('gives the Color of the truncated VCA type the engine keeps', () => {
        expect(linkedDeviceParameterValues('gluten', 'vcaType', 1.9)).toEqual({ vcaCharacter: 0.003 });
    });

    it('derives exact Gluten Amount decimals and strictly distinct integer steps across 0..100', () => {
        expect(linkedDeviceParameterValues('gluten', 'amount', 80)).toEqual({ threshold: -33, ratio: 6.8 });
        expect(linkedDeviceParameterValues('gluten', 'amount', 90)).toEqual({ threshold: -36.5, ratio: 7.4 });

        for (let amount = 1; amount <= 100; amount++) {
            const prev = linkedDeviceParameterValues('gluten', 'amount', amount - 1);
            const curr = linkedDeviceParameterValues('gluten', 'amount', amount);
            expect(curr.threshold).not.toBe(prev.threshold);
            expect(curr.ratio).not.toBe(prev.ratio);
        }
    });

    it('gives nothing for any other parameter or device', () => {
        expect(linkedDeviceParameterValues('gluten', 'threshold', -12)).toEqual({});
        expect(linkedDeviceParameterValues('crust', 'amount', 50)).toEqual({});
    });

    it.each([
        { style: 0, algorithm: 0 },
        { style: 1, algorithm: 1 },
        { style: 2, algorithm: 7 },
        { style: 1.9, algorithm: 1 },
        { style: 99, algorithm: 0 },
        { style: -1, algorithm: 0 },
    ])('gives Crust algorithm $algorithm from style $style', ({ style, algorithm }) => {
        expect(linkedDeviceParameterValues('crust', 'style', style)).toEqual({ algorithm });
    });
});
