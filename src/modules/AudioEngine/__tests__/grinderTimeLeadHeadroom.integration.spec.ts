import { describe, expect, it } from 'vitest';

import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { grinderStore } from '#/modules/Grinder/stores';
import { GRINDER_PRESETS, loadGrinderPatchWithAudio } from '#/modules/Grinder/useCases';

import { shippedWasmModule } from '../testing/shippedWasmModules';
import { GrinderInstance, initSync } from '../wasm/daw_dsp.js';

const SAMPLE_RATE = 48_000;
const BLOCK = 128;
const STARTUP_BLOCKS = 32;
const SIGNAL_BLOCKS = 64;
const SETTLE_BLOCKS = 8;
const TAIL_BLOCKS = 16;
const wasm = initSync({ module: shippedWasmModule('/wasm/daw-dsp/daw_dsp_bg.wasm') });

function configure(preset: (typeof GRINDER_PRESETS)[number]): GrinderInstance {
    const instance = new GrinderInstance(SAMPLE_RATE);
    const target = { status: 'eligible' as const, trackId: 'guitar', deviceId: 'amp' };
    const engineModes: number[] = [];
    injectDependencies(loadGrinderPatchWithAudio, {
        getAllTracks: () => [],
        resolveEligibleDeviceWriteTarget: () => target,
        updateDeviceParam: (_track: string, _device: string, key: string, value: number) => {
            if (key === 'engineMode') {
                engineModes.push(value);
            }
            instance.set_param(key, value);
        },
        updateDevicePatch: () => {},
        persistDeviceParam: () => {},
    });
    try {
        loadGrinderPatchWithAudio(target.deviceId, preset.patch);
        expect(engineModes).toEqual([0]);
        return instance;
    } catch (error) {
        instance.free();
        throw error;
    }
}

function renderBlock(instance: GrinderInstance, block: number, signal: boolean): Float32Array {
    const left = new Float32Array(wasm.memory.buffer, instance.get_input_left_ptr(), BLOCK);
    const right = new Float32Array(wasm.memory.buffer, instance.get_input_right_ptr(), BLOCK);
    for (let frame = 0; frame < BLOCK; frame++) {
        const time = (block * BLOCK + frame) / SAMPLE_RATE;
        const sample = signal ? 0.06 * Math.sin(2 * Math.PI * 220 * time) : 0;
        left[frame] = sample;
        right[frame] = sample;
    }

    const output = instance.process(BLOCK);
    const outputLeft = new Float32Array(wasm.memory.buffer, output, BLOCK);
    const outputRight = new Float32Array(wasm.memory.buffer, instance.get_right_ptr(), BLOCK);
    return Float32Array.from([...outputLeft, ...outputRight]);
}

function peak(samples: Float32Array): number {
    let result = 0;
    for (const sample of samples) {
        if (!Number.isFinite(sample)) {
            throw new TypeError('Non-finite Grinder sample');
        }
        result = Math.max(result, Math.abs(sample));
    }
    return result;
}

describe('Grinder Time Lead shipped circuit output', () => {
    it('keeps startup quiet and bounds driven output while the distortion changes the signal', () => {
        const preset = GRINDER_PRESETS.find(({ id }) => id === 'gr-time-lead');
        if (!preset) {
            throw new Error('Time Lead preset missing');
        }

        expect(preset.patch.engineMode).toBe('circuit');
        expect(preset.patch.limiterEnabled).toBe(true);
        const control = {
            ...preset,
            patch: {
                ...preset.patch,
                prePedals: preset.patch.prePedals.map((pedal) =>
                    pedal.type === 'distortion' ? { ...pedal, enabled: false } : pedal
                ),
            },
        };
        const previousStore = grinderStore.value ?? {};
        let instance: GrinderInstance | undefined;
        let reference: GrinderInstance | undefined;
        try {
            instance = configure(preset);
            reference = configure(control);
            let startupAbsoluteSum = 0;
            let controlStartupAbsoluteSum = 0;
            let drivenPeak = 0;
            let steadyPeak = 0;
            let tailPeak = 0;
            let differenceEnergy = 0;
            for (let block = 0; block < STARTUP_BLOCKS + SIGNAL_BLOCKS + TAIL_BLOCKS; block++) {
                const signal = block >= STARTUP_BLOCKS && block < STARTUP_BLOCKS + SIGNAL_BLOCKS;
                const output = renderBlock(instance, block, signal);
                const comparison = renderBlock(reference, block, signal);
                const blockPeak = peak(output);
                peak(comparison);
                if (block < STARTUP_BLOCKS) {
                    for (const sample of output.subarray(0, BLOCK)) {
                        startupAbsoluteSum += Math.abs(sample);
                    }
                    for (const sample of comparison.subarray(0, BLOCK)) {
                        controlStartupAbsoluteSum += Math.abs(sample);
                    }
                } else if (signal) {
                    drivenPeak = Math.max(drivenPeak, blockPeak);
                    if (block >= STARTUP_BLOCKS + SETTLE_BLOCKS) {
                        steadyPeak = Math.max(steadyPeak, blockPeak);
                        for (let frame = 0; frame < output.length; frame++) {
                            differenceEnergy += ((output[frame] ?? 0) - (comparison[frame] ?? 0)) ** 2;
                        }
                    }
                } else {
                    tailPeak = Math.max(tailPeak, blockPeak);
                }
            }

            // The DSP EL34 silence probe bounds mean absolute left output over 4096 frames.
            // This preset uses the same measurement with its full circuit and pedal settings.
            expect(startupAbsoluteSum / (STARTUP_BLOCKS * BLOCK)).toBeLessThan(1e-4);
            expect(controlStartupAbsoluteSum / (STARTUP_BLOCKS * BLOCK)).toBeLessThan(1e-4);
            expect(steadyPeak).toBeGreaterThan(0);
            expect(steadyPeak).toBeLessThanOrEqual(1);
            // The output limiter saturates at full scale, including its soft knee above the preset threshold.
            expect(drivenPeak).toBeLessThanOrEqual(1);
            expect(tailPeak).toBeLessThanOrEqual(1);
            expect(differenceEnergy).toBeGreaterThan(0);
        } finally {
            instance?.free();
            reference?.free();
            grinderStore.set(previousStore);
            Container.clear();
        }
    });
});
