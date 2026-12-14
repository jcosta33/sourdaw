import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
    createDefaultToasterDeviceState,
    getToasterPresetDeviceState,
    getToasterPresets,
    projectToasterKitToNativePatch,
} from '#/modules/Toaster/useCases';

import { initSync, ToasterInstance } from '../../wasm/daw_dsp.js';

const BLOCK = 128;
const CHANNEL_STRIDE = 4_096;
const SIX_PADS = [0, 1, 2, 3, 4, 5] as const;
/** Keep simultaneous factory hits below full scale with 1 dB of headroom. */
const HEADROOM_PEAK = 10 ** (-1 / 20);
const wasm = initSync({ module: new WebAssembly.Module(readFileSync('public/wasm/daw-dsp/daw_dsp_bg.wasm')) });

const FACTORY_KITS = [
    ...getToasterPresets().map(({ id, name }) => ({ id, name, state: getToasterPresetDeviceState(id) })),
    { id: 'new-device', name: 'newly inserted Plain Bread', state: createDefaultToasterDeviceState() },
] as const;

type Patch = ReturnType<typeof projectToasterKitToNativePatch>;
type Accent = {
    rate: number;
    order: readonly number[];
    velocity: number;
    routed?: readonly number[];
};

function measureAccent(patch: Patch, { rate, order, velocity, routed = [] }: Accent) {
    const toaster = new ToasterInstance(rate, 16);
    try {
        for (const [name, value] of Object.entries(patch)) {
            const padParam = /^pad(\d+)_(.+)$/.exec(name);
            if (padParam) {
                toaster.set_pad_param(Number(padParam[1]), padParam[2]!, value);
            } else {
                toaster.set_param(name, name === 'delay_time' ? value / 1000 : value);
            }
        }
        for (const pad of routed) {
            toaster.set_pad_dry_routed(pad, true);
        }
        for (const pad of order) {
            toaster.note_on(pad, velocity, 60);
        }

        let combinedPeak = 0;
        let parentEnergy = 0;
        let tapEnergy = 0;
        for (let frame = 0; frame < rate; frame += BLOCK) {
            const left = toaster.process(BLOCK);
            const count = Math.min(BLOCK, rate - frame);
            for (const side of [0, 1]) {
                const parentPcm = new Float32Array(wasm.memory.buffer, left + side * CHANNEL_STRIDE * 4, count);
                const tapPcm = routed.map(
                    (pad) =>
                        new Float32Array(wasm.memory.buffer, left + (2 + 2 * pad + side) * CHANNEL_STRIDE * 4, count)
                );
                for (const [offset, parent] of parentPcm.entries()) {
                    const tap = tapPcm.reduce((sum, samples) => sum + samples[offset]!, 0);
                    combinedPeak = Math.max(combinedPeak, Math.abs(parent + tap));
                    parentEnergy += parent * parent;
                    tapEnergy += tap * tap;
                }
            }
        }

        expect(toaster.get_nan_flush_count()).toBe(0);
        return {
            combinedPeak,
            parentRms: Math.sqrt(parentEnergy / (2 * rate)),
            tapRms: Math.sqrt(tapEnergy / (2 * rate)),
        };
    } finally {
        toaster.free();
    }
}

describe.each([44_100, 48_000, 96_000] as const)('shipped Toaster six-pad accents at %d Hz', (rate) => {
    // Metallic Grain's voice and accent calibration is tracked together in #8227.
    it.each(FACTORY_KITS.filter(({ id }) => id !== 'fm-metallic'))(
        'leaves 1 dB of headroom and keeps velocity dynamics on $name',
        ({ state }) => {
            if (!state) {
                throw new Error('Expected the factory kit to serialize');
            }
            const patch = projectToasterKitToNativePatch({ deviceState: state });
            for (const order of [SIX_PADS, SIX_PADS.toReversed()]) {
                const soft = measureAccent(patch, { rate, order, velocity: 36 });
                const medium = measureAccent(patch, { rate, order, velocity: 80 });
                const hard = measureAccent(patch, { rate, order, velocity: 127 });

                for (const accent of [soft, medium, hard]) {
                    expect(accent.combinedPeak).toBeLessThanOrEqual(HEADROOM_PEAK);
                }
                expect(soft.parentRms).toBeGreaterThan(0.005);
                expect(medium.parentRms).toBeGreaterThan(soft.parentRms * 1.2);
                expect(hard.parentRms).toBeGreaterThan(medium.parentRms * 1.1);
            }
        }
    );
});

it.each([
    { id: 'init', originalKickLevel: 0.74 },
    { id: '808-classic', originalKickLevel: 0.8 },
] as const)('keeps the six isolated voices in balance across velocities on $id', ({ id, originalKickLevel }) => {
    const state = getToasterPresetDeviceState(id);
    expect(state).not.toBeNull();
    const patch = projectToasterKitToNativePatch({ deviceState: state });
    for (const velocity of [36, 80, 127]) {
        const reductions = SIX_PADS.map((pad) => {
            const accent = { rate: 48_000, order: [pad], velocity };
            const originalLevel = pad === 0 ? originalKickLevel : 0.8;
            const original = measureAccent({ ...patch, [`pad${pad}_volume`]: originalLevel }, accent);
            const calibrated = measureAccent(patch, accent);
            return 20 * Math.log10(calibrated.parentRms / original.parentRms);
        });
        expect(Math.max(...reductions) - Math.min(...reductions)).toBeLessThan(1);
    }
});

it.each([
    { id: 'sp1200-crunch', order: SIX_PADS, routed: SIX_PADS },
    { id: 'glitch-bread', order: SIX_PADS.toReversed(), routed: [0, 1, 2, 4, 5] },
] as const)('retains headroom when routed taps bypass the parent lo-fi on $id', ({ id, order, routed }) => {
    const state = getToasterPresetDeviceState(id);
    expect(state).not.toBeNull();
    const patch = projectToasterKitToNativePatch({ deviceState: state });
    const accent = measureAccent(patch, { rate: 96_000, order, velocity: 127, routed });

    expect(accent.tapRms).toBeGreaterThan(0.01);
    expect(accent.combinedPeak).toBeLessThanOrEqual(HEADROOM_PEAK);
});

it('uses the saved factory gain once on a routed pad and its parent delay', () => {
    const state = getToasterPresetDeviceState('minimal-techno');
    expect(state).not.toBeNull();
    const patch = projectToasterKitToNativePatch({ deviceState: state });
    const accent = { rate: 48_000, order: [5], velocity: 127, routed: [5] };
    const saved = measureAccent(patch, accent);
    const unity = measureAccent({ ...patch, master_gain: 1 }, accent);

    expect(unity.parentRms).toBeGreaterThan(0.001);
    expect(unity.tapRms).toBeGreaterThan(0.01);
    expect(patch.master_gain).toBe(0.676);
    expect(saved.parentRms / unity.parentRms).toBeCloseTo(0.676, 5);
    expect(saved.tapRms / unity.tapRms).toBeCloseTo(0.676, 5);
});

const EXTRA_OVERLAPS: Record<string, readonly (readonly number[])[]> = {
    '808-classic': [[6, 7, 8, 11, 12, 13]],
    'lofi-crust': [[0, 1, 2, 4, 14, 13]],
    'minimal-techno': [[0, 1, 2, 4, 14, 5]],
    'house-classic': [
        [0, 1, 2, 4, 14, 5],
        [0, 1, 2, 4, 14, 13],
    ],
    'ambient-perc': [
        [0, 1, 2, 4, 14, 5],
        [0, 1, 2, 4, 14, 13],
    ],
    reggaeton: [[0, 1, 2, 4, 14, 5]],
    'world-perc': [
        [0, 1, 2, 4, 14, 11],
        [0, 1, 2, 4, 14, 12],
        [0, 1, 2, 4, 14, 13],
    ],
    'cinematic-perc': [[0, 1, 2, 4, 14, 5]],
    'garage-2step': [[0, 1, 2, 4, 14, 5]],
    afrobeat: [
        [0, 1, 2, 4, 14, 11],
        [0, 1, 2, 4, 14, 12],
        [0, 1, 2, 4, 14, 13],
    ],
    'glitch-bread': [[0, 1, 2, 4, 14, 5]],
    'latin-bread': [
        [0, 1, 2, 4, 14, 12],
        [0, 1, 2, 4, 14, 13],
    ],
};

describe.each([44_100, 48_000, 96_000])('simultaneous factory overlaps at %d Hz', (rate) => {
    it.each(FACTORY_KITS)('protects parent and routed outputs on $name', ({ id, state }) => {
        if (!state) {
            throw new Error('Expected the factory kit to serialize');
        }
        const patch = projectToasterKitToNativePatch({ deviceState: state });
        const standardOverlap: readonly (readonly number[])[] = [[0, 1, 2, 4, 14, 15]];
        const orders = standardOverlap.concat(EXTRA_OVERLAPS[id] ?? []);
        for (const order of orders) {
            const padOrder = order.join(',');
            let previousRms = 0;
            for (const velocity of [32, 64, 100, 127]) {
                const parent = measureAccent(patch, { rate, order, velocity });
                const routed = measureAccent(patch, { rate, order, velocity, routed: order });
                expect(routed.tapRms, `${id} ${padOrder} velocity ${velocity} routed signal`).toBeGreaterThan(0);
                expect(parent.combinedPeak, `${id} ${padOrder} velocity ${velocity} parent`).toBeLessThan(
                    HEADROOM_PEAK
                );
                expect(routed.combinedPeak, `${id} ${padOrder} velocity ${velocity} routed`).toBeLessThan(
                    HEADROOM_PEAK
                );
                expect(parent.parentRms, `${id} ${padOrder} velocity ${velocity} dynamics`).toBeGreaterThan(
                    previousRms
                );
                previousRms = parent.parentRms;
            }
        }
    });
});
