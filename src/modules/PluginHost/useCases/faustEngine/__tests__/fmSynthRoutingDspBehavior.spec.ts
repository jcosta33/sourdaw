// @vitest-environment node
import { readFileSync } from 'node:fs';

import {
    FaustMonoDspGenerator,
    type FaustMonoDspGenerator as FaustMonoDspGeneratorType,
} from '@grame/faustwasm/dist/esm/index.js';
import { beforeAll, describe, expect, it } from 'vitest';

import { loadFaustCompilerForSpec } from '../../../testing/loadFaustCompilerForSpec';

const DSP_FILE = 'src/modules/PluginHost/useCases/faustEngine/dsp/fm-synth.dsp';
const SAMPLE_RATE = 44100;
const BLOCK_SIZE = 128;

describe('FM Synth routing selection', () => {
    let generator: FaustMonoDspGeneratorType;
    let algorithmAddress: string;
    let gateAddress: string;

    beforeAll(async () => {
        const compiler = await loadFaustCompilerForSpec();
        const created = new FaustMonoDspGenerator();
        const compiled = await created.compile(compiler, 'fm_synth', readFileSync(DSP_FILE, 'utf8'), '-I libraries/');
        if (!compiled) {
            throw new Error('fm-synth.dsp must compile');
        }
        generator = created;
        const json: { ui: { items: { address: string }[] }[] } = JSON.parse(generator.getJSON());
        const controls = json.ui.flatMap((group) => group.items);
        const algorithm = controls.find((control) => control.address.endsWith('/algorithm'));
        const gate = controls.find((control) => control.address.endsWith('/gate'));
        if (!algorithm || !gate) {
            throw new Error('FM Synth must expose algorithm and gate');
        }
        algorithmAddress = algorithm.address;
        gateAddress = gate.address;
    }, 120_000);

    async function render(algorithm: number): Promise<number[]> {
        const processor = await generator.createOfflineProcessor(SAMPLE_RATE, BLOCK_SIZE);
        processor.start();
        processor.setParamValue(algorithmAddress, algorithm);
        processor.setParamValue(gateAddress, 1);
        const inputs = Array.from({ length: processor.getNumInputs() }, () => new Float32Array(BLOCK_SIZE));
        const outputs = Array.from({ length: processor.getNumOutputs() }, () => new Float32Array(BLOCK_SIZE));
        const samples: number[] = [];
        for (let block = 0; block < 16; block++) {
            processor.compute(inputs, outputs);
            const channel = outputs[0];
            if (!channel) {
                throw new Error('FM Synth must produce audio');
            }
            samples.push(...channel);
        }
        return samples;
    }

    it('renders four distinct routings and resolves fractional slider values to their existing routing', async () => {
        const routings = await Promise.all([0, 1, 2, 3].map(render));
        expect(new Set(routings.map((samples) => samples.join(','))).size).toBe(4);
        for (const [value, expected] of [
            [0.25, 0],
            [0.75, 0],
            [1.25, 1],
            [1.75, 1],
            [2.75, 2],
        ] as const) {
            expect(await render(value)).toEqual(routings[expected]);
        }
    });
});
