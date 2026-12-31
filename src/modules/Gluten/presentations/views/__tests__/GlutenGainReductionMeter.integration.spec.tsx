import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { act, cleanup, render, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, it } from 'vitest';

import { GlutenInstance, initSync } from '../../../../../../public/wasm/daw-dsp/daw_dsp.js';
import { glutenMeterStore, glutenStore, updateGlutenMeters } from '../../../stores/glutenStore';
import { GlutenPanel } from '../GlutenPanel';

const RATE = 48_000;
const BLOCK = 128;
let memory: WebAssembly.Memory;

beforeAll(() => {
    const bytes = readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm'));
    memory = initSync({ module: new WebAssembly.Module(bytes) }).memory;
});

afterEach(() => {
    cleanup();
    glutenMeterStore.set({});
    glutenStore.set({});
});

it('shows measured compression and bypass on only the addressed panel', () => {
    const engine = new GlutenInstance(RATE);
    try {
        engine.set_param('threshold', -30);
        engine.set_param('ratio', 8);
        for (let block = 0; block < 750; block++) {
            const left = new Float32Array(memory.buffer, engine.get_input_left_ptr(), BLOCK);
            const right = new Float32Array(memory.buffer, engine.get_input_right_ptr(), BLOCK);
            for (let frame = 0; frame < BLOCK; frame++) {
                const sample = 0.5 * Math.sin((2 * Math.PI * 1000 * (block * BLOCK + frame)) / RATE);
                left[frame] = sample;
                right[frame] = sample;
            }
            engine.process(BLOCK);
        }

        const reduction = engine.get_gr_db();
        expect(reduction).toBeLessThan(-1);

        const target = render(<GlutenPanel deviceId="target" />);
        const other = render(<GlutenPanel deviceId="other" />);
        const targetMeter = within(target.container).getByRole('meter', { name: 'Init gain reduction meter' });
        const otherMeter = within(other.container).getByRole('meter', { name: 'Init gain reduction meter' });

        act(() => {
            updateGlutenMeters('other', { grDb: -2, inputDb: -12, outputDb: -14 });
            updateGlutenMeters('target', {
                grDb: reduction,
                inputDb: engine.get_input_db(),
                outputDb: engine.get_output_db(),
            });
        });
        expect(targetMeter).toHaveAttribute('aria-valuenow', String(Math.round(reduction * 10) / 10));
        expect(otherMeter).toHaveAttribute('aria-valuenow', '-2');

        engine.set_param('bypass', 1);
        engine.process(BLOCK);
        const bypassReduction = engine.get_gr_db();
        expect(bypassReduction).toBe(0);
        act(() => {
            updateGlutenMeters('target', {
                grDb: bypassReduction,
                inputDb: engine.get_input_db(),
                outputDb: engine.get_output_db(),
            });
        });
        expect(targetMeter).toHaveAttribute('aria-valuenow', '0');
        expect(otherMeter).toHaveAttribute('aria-valuenow', '-2');
    } finally {
        engine.free();
    }
});
