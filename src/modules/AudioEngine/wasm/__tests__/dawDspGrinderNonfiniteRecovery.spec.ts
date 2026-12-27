import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import grinderAudioParamContract from '../../services/grinderAudioParamContract.json';
import { GrinderInstance, initSync } from '../daw_dsp.js';

const SAMPLE_RATE = 48_000;
const BLOCK_FRAMES = 128;
const MAX_GRINDER_BLOCK_SIZE = 2048;
const POISON_FRAME = 37;
const WARMUP_BLOCKS = 4;
const RECOVERY_BLOCKS = 4;
const SILENCE_BLOCKS = 200;
const REOPEN_BLOCKS = 8;

const AUTOMATABLE_PARAM_COUNT = grinderAudioParamContract.length;
const AUTOMATABLE_PARAM_INDEX = new Map(grinderAudioParamContract.map((param, index) => [param.name, index]));

const GAIN_PARAM_INDEX = AUTOMATABLE_PARAM_INDEX.get('gain') ?? 0;
const INPUT_GAIN_PARAM_INDEX = AUTOMATABLE_PARAM_INDEX.get('inputGain') ?? 7;
const MASTER_PARAM_INDEX = AUTOMATABLE_PARAM_INDEX.get('master') ?? 6;

const wasmBytes = readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm'));
const wasm = initSync({ module: new WebAssembly.Module(wasmBytes) });

function configureInstance(inputMode: number): GrinderInstance {
    const instance = new GrinderInstance(SAMPLE_RATE);
    instance.set_param('inputMode', inputMode);
    instance.set_param('gateEnabled', 1);
    instance.set_param('gateThreshold', -40);
    instance.set_param('gateAttack', 2);
    instance.set_param('gateRelease', 20);
    instance.set_param('channel', 1);
    return instance;
}

function makeSineBlock(startSample: number, frames = BLOCK_FRAMES): Float32Array {
    const buffer = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
        const phase = ((startSample + i) * 2 * Math.PI * 220) / SAMPLE_RATE;
        buffer[i] = Math.sin(phase) * 0.25;
    }
    return buffer;
}

function writeInputs(instance: GrinderInstance, leftSamples: Float32Array, rightSamples: Float32Array): void {
    const frames = Math.min(leftSamples.length, rightSamples.length);
    const leftView = new Float32Array(wasm.memory.buffer, instance.get_input_left_ptr(), frames);
    const rightView = new Float32Array(wasm.memory.buffer, instance.get_input_right_ptr(), frames);
    leftView.set(leftSamples.subarray(0, frames));
    rightView.set(rightSamples.subarray(0, frames));
}

function writeAutomation(instance: GrinderInstance, frames: number, startSample: number, offset: number): void {
    const totalLength = AUTOMATABLE_PARAM_COUNT + AUTOMATABLE_PARAM_COUNT * MAX_GRINDER_BLOCK_SIZE;
    const automation = new Float32Array(wasm.memory.buffer, instance.get_automation_values_ptr(), totalLength);
    automation.fill(0);

    automation[GAIN_PARAM_INDEX] = frames;
    automation[INPUT_GAIN_PARAM_INDEX] = frames;
    automation[MASTER_PARAM_INDEX] = frames;

    for (let f = 0; f < frames; f++) {
        const phase = Math.sin((startSample + offset + f) * 0.01);
        automation[AUTOMATABLE_PARAM_COUNT + GAIN_PARAM_INDEX * MAX_GRINDER_BLOCK_SIZE + f] = 5.5 + 1.5 * phase;
        automation[AUTOMATABLE_PARAM_COUNT + INPUT_GAIN_PARAM_INDEX * MAX_GRINDER_BLOCK_SIZE + f] = 3.0 * phase;
        automation[AUTOMATABLE_PARAM_COUNT + MASTER_PARAM_INDEX * MAX_GRINDER_BLOCK_SIZE + f] = 5.0 + phase;
    }
}

function runBlock(
    instance: GrinderInstance,
    leftSamples: Float32Array,
    rightSamples: Float32Array,
    automated: boolean,
    startSample: number,
    offset: number
): { left: Float32Array; right: Float32Array } {
    const frames = Math.min(leftSamples.length, rightSamples.length);
    writeInputs(instance, leftSamples, rightSamples);
    if (automated) {
        writeAutomation(instance, frames, startSample, offset);
    }
    const leftPtr = automated ? instance.process_automated(frames) : instance.process(frames);
    const rightPtr = instance.get_right_ptr();

    // Re-read views after process/process_automated in case wasm memory grew.
    const outLeft = new Float32Array(wasm.memory.buffer, leftPtr, frames).slice();
    const outRight = new Float32Array(wasm.memory.buffer, rightPtr, frames).slice();

    for (let i = 0; i < frames; i++) {
        expect(Number.isFinite(outLeft[i])).toBe(true);
        expect(Number.isFinite(outRight[i])).toBe(true);
    }
    return { left: outLeft, right: outRight };
}

function expectMetersFinite(instance: GrinderInstance): void {
    expect(Number.isFinite(instance.get_input_db())).toBe(true);
    expect(Number.isFinite(instance.get_preamp_db())).toBe(true);
    expect(Number.isFinite(instance.get_power_amp_db())).toBe(true);
    expect(Number.isFinite(instance.get_output_db())).toBe(true);
    expect(Number.isFinite(instance.get_gate_open())).toBe(true);
    expect(Number.isFinite(instance.get_gate_envelope_db())).toBe(true);
    expect(Number.isFinite(instance.get_sag_voltage())).toBe(true);
}

type PoisonedChannels = 'both' | 'left' | 'right';

type RecoveryCase = {
    label: string;
    invalid: number;
    automated: boolean;
    inputMode: number;
    poisonedChannels: PoisonedChannels;
};

function runNonfiniteRecoveryCase({ invalid, automated, inputMode, poisonedChannels }: RecoveryCase): number {
    const instance = configureInstance(inputMode);
    const reference = configureInstance(inputMode);

    try {
        // 1. Warm up with finite audio
        for (let b = 0; b < WARMUP_BLOCKS; b++) {
            const base = b * BLOCK_FRAMES;
            const sine = makeSineBlock(base);
            runBlock(instance, sine, sine, automated, base, 0);
            runBlock(reference, sine, sine, automated, base, 0);
        }
        expect(instance.get_nan_flush_count()).toBe(0);
        expect(instance.get_gate_open()).toBeGreaterThan(0.99);

        // 2. Inject one poisoned frame on the selected channel(s); reference omits that frame
        const poisonBase = WARMUP_BLOCKS * BLOCK_FRAMES;
        const refSamples = makeSineBlock(poisonBase);
        const poisonedLeft = refSamples.slice();
        const poisonedRight = refSamples.slice();
        if (poisonedChannels !== 'right') {
            poisonedLeft[POISON_FRAME] = invalid;
        }
        if (poisonedChannels !== 'left') {
            poisonedRight[POISON_FRAME] = invalid;
        }

        runBlock(instance, poisonedLeft, poisonedRight, automated, poisonBase, 0);
        runBlock(
            reference,
            refSamples.subarray(0, POISON_FRAME),
            refSamples.subarray(0, POISON_FRAME),
            automated,
            poisonBase,
            0
        );
        runBlock(
            reference,
            refSamples.subarray(POISON_FRAME + 1),
            refSamples.subarray(POISON_FRAME + 1),
            automated,
            poisonBase,
            POISON_FRAME + 1
        );

        expect(instance.get_nan_flush_count()).toBeGreaterThan(0);
        expect(instance.get_nan_flush_count()).toBe(2);
        expect(reference.get_nan_flush_count()).toBe(0);
        expectMetersFinite(instance);

        // 3. Subsequent finite blocks recover cleanly and match healthy reference
        for (let b = 0; b < RECOVERY_BLOCKS; b++) {
            const base = (WARMUP_BLOCKS + 1 + b) * BLOCK_FRAMES;
            const sine = makeSineBlock(base);
            const actual = runBlock(instance, sine, sine, automated, base, 0);
            const expected = runBlock(reference, sine, sine, automated, base, 0);
            expect(instance.get_nan_flush_count()).toBe(2);
            expectMetersFinite(instance);
            expect(actual.left).toEqual(expected.left);
            expect(actual.right).toEqual(expected.right);
        }

        // 4. Subsequent silence closes the gate cleanly and matches reference
        const silence = new Float32Array(BLOCK_FRAMES);
        for (let b = 0; b < SILENCE_BLOCKS; b++) {
            const base = (WARMUP_BLOCKS + 1 + RECOVERY_BLOCKS + b) * BLOCK_FRAMES;
            const actual = runBlock(instance, silence, silence, automated, base, 0);
            const expected = runBlock(reference, silence, silence, automated, base, 0);
            expect(actual.left).toEqual(expected.left);
            expect(actual.right).toEqual(expected.right);
        }
        expectMetersFinite(instance);
        expect(instance.get_gate_open()).toBeLessThan(0.001);

        // 5. Finite audio after closed-gate silence reopens the gate and matches reference
        for (let b = 0; b < REOPEN_BLOCKS; b++) {
            const base = (WARMUP_BLOCKS + 1 + RECOVERY_BLOCKS + SILENCE_BLOCKS + b) * BLOCK_FRAMES;
            const sine = makeSineBlock(base);
            const actual = runBlock(instance, sine, sine, automated, base, 0);
            const expected = runBlock(reference, sine, sine, automated, base, 0);
            expect(instance.get_nan_flush_count()).toBe(2);
            expectMetersFinite(instance);
            expect(actual.left).toEqual(expected.left);
            expect(actual.right).toEqual(expected.right);
        }
        return instance.get_gate_open();
    } finally {
        instance.free();
        reference.free();
    }
}

describe('compiled Grinder WASM non-finite recovery', () => {
    const bothChannelCases: RecoveryCase[] = [
        {
            label: 'NaN (process, Instrument)',
            invalid: Number.NaN,
            automated: false,
            inputMode: 0,
            poisonedChannels: 'both',
        },
        {
            label: 'Infinity (process, Line)',
            invalid: Number.POSITIVE_INFINITY,
            automated: false,
            inputMode: 1,
            poisonedChannels: 'both',
        },
        {
            label: '-Infinity (process, Reamp)',
            invalid: Number.NEGATIVE_INFINITY,
            automated: false,
            inputMode: 2,
            poisonedChannels: 'both',
        },
        {
            label: 'NaN (process_automated, Instrument)',
            invalid: Number.NaN,
            automated: true,
            inputMode: 0,
            poisonedChannels: 'both',
        },
        {
            label: 'Infinity (process_automated, Line)',
            invalid: Number.POSITIVE_INFINITY,
            automated: true,
            inputMode: 1,
            poisonedChannels: 'both',
        },
        {
            label: '-Infinity (process_automated, Reamp)',
            invalid: Number.NEGATIVE_INFINITY,
            automated: true,
            inputMode: 2,
            poisonedChannels: 'both',
        },
    ];

    const oneSidedCases: RecoveryCase[] = (['left', 'right'] as const).flatMap((poisonedChannels) =>
        [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY].flatMap((invalid) =>
            [false, true].map((automated) => ({
                label: `${invalid} (${automated ? 'process_automated' : 'process'}, ${poisonedChannels}-only)`,
                invalid,
                automated,
                inputMode: 0,
                poisonedChannels,
            }))
        )
    );

    it.each(bothChannelCases)(
        'recovers cleanly to healthy reference and closes and reopens the gate after $label',
        (testCase) => {
            expect(runNonfiniteRecoveryCase(testCase)).toBeGreaterThan(0.99);
        }
    );

    it.each(oneSidedCases)(
        'recovers cleanly to healthy reference and closes and reopens the gate after $label',
        (testCase) => {
            expect(runNonfiniteRecoveryCase(testCase)).toBeGreaterThan(0.99);
        }
    );

    it('ignores non-finite parameter writes through the public GrinderInstance set_param path', () => {
        const cases: Array<[string, number, number]> = [
            ['outputMix', 0.85, Number.NaN],
            ['cleanBlend', 0.15, Number.NaN],
            ['tubeBias', 0.58, Number.NaN],
            ['limiterThreshold', -6, Number.NaN],
            ['cabIrSlot', 1, Number.POSITIVE_INFINITY],
        ];

        for (const [name, finiteValue, invalidValue] of cases) {
            const instance = configureInstance(0);
            const reference = configureInstance(0);
            try {
                instance.set_param(name, finiteValue);
                reference.set_param(name, finiteValue);

                for (let b = 0; b < WARMUP_BLOCKS; b++) {
                    const base = b * BLOCK_FRAMES;
                    const sine = makeSineBlock(base);
                    runBlock(instance, sine, sine, false, base, 0);
                    runBlock(reference, sine, sine, false, base, 0);
                }

                instance.set_param(name, invalidValue);

                for (let b = 0; b < RECOVERY_BLOCKS; b++) {
                    const base = (WARMUP_BLOCKS + b) * BLOCK_FRAMES;
                    const sine = makeSineBlock(base);
                    const actual = runBlock(instance, sine, sine, false, base, 0);
                    const expected = runBlock(reference, sine, sine, false, base, 0);
                    expectMetersFinite(instance);
                    expect(actual.left).toEqual(expected.left);
                    expect(actual.right).toEqual(expected.right);
                }
            } finally {
                instance.free();
                reference.free();
            }
        }
    });
});
