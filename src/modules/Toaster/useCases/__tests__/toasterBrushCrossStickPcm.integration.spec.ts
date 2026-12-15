import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { initSync, ToasterInstance } from '../../../../../public/wasm/daw-dsp/daw_dsp.js';
import { fromToasterKitState, toToasterKitState } from '../../models/ToasterKitState';
import { getToasterPresetKit } from '../getToasterPresetKit';
import { projectToasterKitToEngineMessages } from '../projectToasterKitToEngineMessages';
import { projectToasterKitToNativePatch } from '../projectToasterKitToNativePatch';

import type { ToasterKit } from '../../models/ToasterKit';

const wasmModule = new WebAssembly.Module(readFileSync(resolve('public/wasm/daw-dsp/daw_dsp_bg.wasm')));
const { memory } = initSync({ module: wasmModule });

const CASES = [
    { preset: 'ambient-perc', pad: 1, voice: 'brush', legacy: 'shaker', wireId: 34, legacyWireId: 11 },
    { preset: 'jazz-brush', pad: 1, voice: 'brush', legacy: 'shaker', wireId: 34, legacyWireId: 11 },
    { preset: 'jazz-brush', pad: 4, voice: 'cross-stick', legacy: 'rimshot', wireId: 35, legacyWireId: 25 },
    { preset: 'acoustic-bread', pad: 4, voice: 'cross-stick', legacy: 'rimshot', wireId: 35, legacyWireId: 25 },
] as const;

function renderHit(kit: ToasterKit, pad: number, velocity: number, rate: number, dry: boolean, wireId?: number) {
    const engine = new ToasterInstance(rate, kit.pads.length);
    const left = new Float32Array(rate);
    const right = new Float32Array(rate);
    try {
        for (const message of projectToasterKitToEngineMessages({ kit })) {
            if (message.type === 'param') {
                const { name, value } = message;
                engine.set_param(name, name === 'delay_time' ? value / 1000 : value);
            } else {
                engine.set_pad_param(message.pad, message.name, message.value);
            }
        }
        if (wireId !== undefined) {
            engine.set_pad_param(pad, 'engine_type', wireId);
        }
        if (dry) {
            engine.set_pad_param(pad, 'send_reverb', 0);
            engine.set_pad_param(pad, 'send_delay', 0);
        }
        engine.note_on(pad, velocity, 60);
        for (let frame = 0; frame < left.length; frame += 128) {
            const count = Math.min(128, left.length - frame);
            const leftPtr = engine.process(count);
            left.set(new Float32Array(memory.buffer, leftPtr, count), frame);
            right.set(new Float32Array(memory.buffer, engine.get_right_ptr(), count), frame);
        }
        expect(engine.get_nan_flush_count()).toBe(0);
        expect(left.every(Number.isFinite) && right.every(Number.isFinite)).toBe(true);
        return { left, right };
    } finally {
        engine.free();
    }
}

function peak(samples: Float32Array): number {
    return samples.reduce((highest, sample) => Math.max(highest, Math.abs(sample)), 0);
}

function energy(samples: Float32Array, from: number, to: number): number {
    return samples.subarray(from, to).reduce((sum, sample) => sum + sample * sample, 0);
}

function getKit(preset: string): ToasterKit {
    const kit = getToasterPresetKit(preset);
    if (!kit) {
        throw new Error(`Missing Toaster preset ${preset}`);
    }
    return kit;
}

function compareAcousticEnvelope(preset: string, pad: number, legacy: ToasterKit['pads'][number]['engineType']) {
    const rate = 48_000;
    const kit = getKit(preset);
    const original = structuredClone(kit);
    original.pads[pad]!.engineType = legacy;
    const hit = renderHit(kit, pad, 100, rate, true).left;
    const oldHit = renderHit(original, pad, 100, rate, true).left;
    return {
        hit,
        early: energy(hit, 0, 480),
        total: energy(hit, 0, rate),
        legacyEarlyShare: energy(oldHit, 0, 480) / energy(oldHit, 0, rate),
    };
}

describe('Toaster acoustic articulations in shipped DSP', () => {
    it.each(CASES.filter(({ voice }) => voice === 'brush'))(
        '$preset pad $pad has a brush attack and sweep',
        ({ preset, pad, legacy }) => {
            const { hit, early, total, legacyEarlyShare } = compareAcousticEnvelope(preset, pad, legacy);
            expect(Math.abs(early / total - legacyEarlyShare)).toBeGreaterThan(0.05);
            expect(energy(hit, 960, 4800)).toBeGreaterThan(early * 1.5);
            expect(energy(hit, 24_000, 48_000)).toBeLessThan(total * 0.0001);
        }
    );

    it.each(CASES.filter(({ voice }) => voice === 'cross-stick'))(
        '$preset pad $pad has a cross-stick attack and resonant body',
        ({ preset, pad, legacy }) => {
            const { hit, early, total, legacyEarlyShare } = compareAcousticEnvelope(preset, pad, legacy);
            expect(Math.abs(early / total - legacyEarlyShare)).toBeGreaterThan(0.05);
            expect(energy(hit, 240, 1440)).toBeGreaterThan(total * 0.05);
            expect(early).toBeGreaterThan(total * 0.6);
            expect(energy(hit, 4800, 48_000)).toBeLessThan(total * 0.0001);
        }
    );

    it.each(CASES)(
        '$preset pad $pad requires the exact new articulation ID',
        ({ preset, pad, wireId, legacyWireId }) => {
            const kit = getKit(preset);
            const firstBlock = (id: number) => renderHit(kit, pad, 100, 48_000, true, id).left.subarray(0, 128);
            const exact = firstBlock(wireId);
            const fallback = firstBlock(99);
            const legacy = firstBlock(legacyWireId);

            expect(peak(exact)).toBeGreaterThan(0.001);
            expect(exact).not.toEqual(fallback);
            expect(exact).not.toEqual(legacy);
            expect(firstBlock(wireId + 0.5)).toEqual(fallback);
            expect(firstBlock(legacyWireId + 0.5)).toEqual(legacy);
        }
    );

    it.each(CASES)('$preset pad $pad keeps velocity contrast and headroom', ({ preset, pad }) => {
        const kit = getKit(preset);
        for (const rate of [44_100, 48_000, 96_000]) {
            let previousEnergy = 0;
            for (const velocity of [32, 64, 100, 127]) {
                const { left, right } = renderHit(kit, pad, velocity, rate, false);
                const currentEnergy = energy(left, 0, rate) + energy(right, 0, rate);
                expect(Math.max(peak(left), peak(right))).toBeLessThan(0.502);
                expect(Math.max(peak(left), peak(right))).toBeGreaterThan(0.003);
                expect(currentEnergy).toBeGreaterThan(previousEnergy * 1.1);
                previousEnergy = currentEnergy;
            }
        }
    });

    it.each(CASES)(
        '$preset pad $pad changes timbre with velocity while Volume only scales level',
        ({ preset, pad }) => {
            const rate = 48_000;
            const kit = getKit(preset);
            const softHit = renderHit(kit, pad, 32, rate, true).left;
            const loudHit = renderHit(kit, pad, 127, rate, true).left;
            kit.pads[pad]!.volume *= 0.5;
            const turnedDown = renderHit(kit, pad, 127, rate, true).left;
            const earlyShare = (hit: Float32Array) => energy(hit, 0, 480) / energy(hit, 0, rate);

            expect(Math.abs(earlyShare(loudHit) - earlyShare(softHit))).toBeGreaterThan(0.005);
            expect(earlyShare(turnedDown)).toBeCloseTo(earlyShare(loudHit), 5);
            expect(energy(turnedDown, 0, rate) / energy(loudHit, 0, rate)).toBeCloseTo(0.25, 5);
        }
    );

    it.each(CASES)(
        '$preset pad $pad recall preserves explicit new and legacy voices',
        ({ preset, pad, voice, legacy, wireId, legacyWireId }) => {
            const kit = getKit(preset);
            const legacyKit = structuredClone(kit);
            legacyKit.pads[pad]!.engineType = legacy;
            const rate = 48_000;
            for (const [authoredKit, identity, id] of [
                [kit, voice, wireId],
                [legacyKit, legacy, legacyWireId],
            ] as const) {
                const state = toToasterKitState(authoredKit);
                const recalled = fromToasterKitState(structuredClone(state));
                expect(recalled.pads[pad]?.engineType).toBe(identity);
                expect(projectToasterKitToNativePatch({ deviceState: state })[`pad${pad}_engine_type`]).toBe(id);
                const { left, right } = renderHit(recalled, pad, 100, rate, false);
                const fresh = renderHit(authoredKit, pad, 100, rate, false);
                expect(left).toEqual(fresh.left);
                expect(right).toEqual(fresh.right);
            }
        }
    );
});
