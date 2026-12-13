import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { getToasterPresetDeviceState, projectToasterKitToNativePatch } from '#/modules/Toaster/useCases';

import { initSync, ToasterInstance } from '../../wasm/daw_dsp.js';

const BLOCK = 128;
const CHANNEL_STRIDE = 4096;
const FACTORY = getToasterPresetDeviceState('808-classic');
const TARGET_PADS = [6, 7, 8, 11, 12, 13];
const FACTORY_PATCH = projectToasterKitToNativePatch({ deviceState: FACTORY });

const wasmBytes = readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm'));
const wasm = initSync({ module: new WebAssembly.Module(wasmBytes) });

type RenderOptions = {
    patch?: Readonly<Record<string, number>>;
    precedingPatch?: Readonly<Record<string, number>>;
    velocity?: number;
};

function render(
    rate: number,
    pads: readonly number[],
    { patch = FACTORY_PATCH, precedingPatch = {}, velocity = 127 }: RenderOptions = {}
): { left: Float32Array; right: Float32Array; peak: number; digest: string } {
    const toaster = new ToasterInstance(rate, 16);
    try {
        for (const kit of [precedingPatch, patch]) {
            for (const [key, value] of Object.entries(kit)) {
                const padParam = /^pad(\d+)_(.+)$/.exec(key);
                if (padParam) {
                    toaster.set_pad_param(Number(padParam[1]), padParam[2]!, value);
                } else {
                    toaster.set_param(key, key === 'delay_time' ? value / 1000 : value);
                }
            }
        }

        for (const pad of pads) {
            toaster.note_on(pad, velocity, 60);
        }
        const frames = Math.ceil((rate * 0.32) / BLOCK) * BLOCK;
        const left = new Float32Array(frames);
        const right = new Float32Array(frames);
        let peak = 0;
        for (let frame = 0; frame < frames; frame += BLOCK) {
            const base = toaster.process(BLOCK);
            left.set(new Float32Array(wasm.memory.buffer, base, BLOCK), frame);
            right.set(new Float32Array(wasm.memory.buffer, base + CHANNEL_STRIDE * 4, BLOCK), frame);
        }
        for (const channel of [left, right]) {
            peak = channel.reduce((max, sample) => Math.max(max, Math.abs(sample)), peak);
        }
        expect(toaster.get_nan_flush_count()).toBe(0);
        expect(Number.isFinite(peak)).toBe(true);
        const digest = createHash('sha256')
            .update(new Uint8Array(left.buffer))
            .update(new Uint8Array(right.buffer))
            .digest('hex');
        return { left, right, peak, digest };
    } finally {
        toaster.free();
    }
}

function pcmWindow(pcm: Float32Array, rate: number, startMs: number, endMs: number): Float32Array {
    return pcm.subarray(Math.round((startMs * rate) / 1000), Math.round((endMs * rate) / 1000));
}

function rms(samples: Float32Array): number {
    return Math.sqrt(samples.reduce((energy, sample) => energy + sample ** 2, 0) / samples.length);
}

function strongestBand(
    samples: Float32Array,
    rate: number,
    lowHz: number,
    highHz: number,
    stepHz = 2
): { hz: number; magnitude: number } {
    const tapered = samples.map(
        (sample, index) => sample * (0.5 - 0.5 * Math.cos((2 * Math.PI * index) / samples.length))
    );
    let strongest = { hz: 0, magnitude: 0 };
    for (let hz = lowHz; hz <= highHz; hz += stepHz) {
        const coefficient = 2 * Math.cos((2 * Math.PI * hz) / rate);
        let oneBack = 0;
        let twoBack = 0;
        for (const sample of tapered) {
            const current = sample + coefficient * oneBack - twoBack;
            twoBack = oneBack;
            oneBack = current;
        }
        const magnitude = Math.sqrt(Math.max(0, oneBack ** 2 + twoBack ** 2 - coefficient * oneBack * twoBack));
        if (magnitude > strongest.magnitude) {
            strongest = { hz, magnitude };
        }
    }
    return strongest;
}

function bodyPitch(pcm: Float32Array, rate: number): number {
    return strongestBand(pcmWindow(pcm, rate, 12, 110), rate, 60, 1_500).hz;
}

describe.each([44_100, 48_000, 96_000])('shipped Sourdough 808 PCM at %d Hz', (rate) => {
    it('rings the three toms in their ordered 808 service pitch bands and follows Tune', () => {
        expect(FACTORY).not.toBeNull();
        for (const [pad, low, high] of [
            [6, 80, 100],
            [7, 120, 160],
            [8, 165, 220],
        ] as const) {
            const neutral = bodyPitch(render(rate, [pad]).left, rate);
            expect(neutral).toBeGreaterThanOrEqual(low);
            expect(neutral).toBeLessThanOrEqual(high);
            const tuneKey = `pad${pad}_tune`;
            const raised = render(rate, [pad], { patch: { ...FACTORY_PATCH, [tuneKey]: FACTORY_PATCH[tuneKey]! + 7 } });
            expect(bodyPitch(raised.left, rate) / neutral).toBeGreaterThan(1.35);
        }
    });

    it('gives each conga a short upper mode and lets the low body ring longer', () => {
        const tails: number[] = [];
        for (const [pad, center] of [
            [12, 185],
            [13, 400],
        ] as const) {
            const { left, peak } = render(rate, [pad]);
            expect(Math.abs(bodyPitch(left, rate) - center)).toBeLessThan(12);
            const early = pcmWindow(left, rate, 0, 26);
            const late = pcmWindow(left, rate, 65, 110);
            const upper = Math.round(1.59 * center);
            const strength = (samples: Float32Array) =>
                strongestBand(samples, rate, upper - 25, upper + 25).magnitude /
                strongestBand(samples, rate, center - 25, center + 25).magnitude;
            const earlyUpper = strength(early);
            expect(earlyUpper).toBeGreaterThan(0.09);
            expect(strength(late)).toBeLessThan(earlyUpper * 0.3);
            tails.push(rms(late) / rms(early));

            const short = render(rate, [pad], { patch: { ...FACTORY_PATCH, [`pad${pad}_decay`]: 0.1 } });
            const long = render(rate, [pad], { patch: { ...FACTORY_PATCH, [`pad${pad}_decay`]: 0.9 } });
            expect(rms(pcmWindow(long.left, rate, 80, 130))).toBeGreaterThan(
                rms(pcmWindow(short.left, rate, 80, 130)) * 2
            );
            const tuned = render(rate, [pad], { patch: { ...FACTORY_PATCH, [`pad${pad}_tune`]: 7 } });
            expect(bodyPitch(tuned.left, rate) / center).toBeCloseTo(2 ** (7 / 12), 1);
            expect(render(rate, [pad], { velocity: 45 }).peak).toBeLessThan(peak * 0.55);
        }
        expect(tails[0]).toBeGreaterThan(tails[1]! * 2);
    });

    it('plays maracas as a short, broadband burst', () => {
        const { left } = render(rate, [11]);
        const attack = pcmWindow(left, rate, 0, 26);
        const lowBand = strongestBand(attack, rate, 200, 900, 10).magnitude;
        const middleBand = strongestBand(attack, rate, 2_000, 4_000, 10).magnitude;
        const highBand = strongestBand(attack, rate, 6_000, 8_000, 10).magnitude;
        expect(lowBand).toBeGreaterThan(middleBand * 0.45);
        expect(highBand).toBeGreaterThan(middleBand * 0.45);
        expect(rms(attack)).toBeGreaterThan(0.015);
        expect(rms(pcmWindow(left, rate, 130, 160))).toBeLessThan(rms(attack) * 0.08);
    });

    it('leaves headroom when all six factory hits land together', () => {
        const soft = render(rate, TARGET_PADS, { velocity: 36 });
        const medium = render(rate, TARGET_PADS, { velocity: 80 });
        const hard = render(rate, TARGET_PADS);

        expect(soft.peak).toBeGreaterThan(0.1);
        expect(medium.peak).toBeGreaterThan(soft.peak * 1.5);
        expect(hard.peak).toBeGreaterThan(medium.peak * 1.3);
        expect(hard.peak).toBeLessThan(0.8);
    });

    it('balances the six attacks and preserves each pad’s response to velocity', () => {
        let summedHardPeaks = 0;
        for (const pad of TARGET_PADS) {
            const soft = render(rate, [pad], { velocity: 36 });
            const medium = render(rate, [pad], { velocity: 80 });
            const hard = render(rate, [pad]);
            summedHardPeaks += hard.peak;

            for (const channel of ['left', 'right'] as const) {
                const attackRms = (pcm: Float32Array) => rms(pcmWindow(pcm, rate, 0, 26));
                const softAttack = attackRms(soft[channel]);
                const mediumAttack = attackRms(medium[channel]);
                const hardAttack = attackRms(hard[channel]);
                expect(softAttack).toBeGreaterThan(0.01);
                expect(mediumAttack).toBeGreaterThan(softAttack * 1.7);
                expect(hardAttack).toBeGreaterThan(mediumAttack * 1.4);
                expect(hardAttack).toBeGreaterThan(0.06);
                expect(hardAttack).toBeLessThan(0.1);
            }
        }

        // Summing the individual peaks also bounds their linear sum
        // when the same six hard hits start at different times.
        expect(summedHardPeaks).toBeLessThan(1);
    });

    it('clears the tom level provenance when an unmarked patch replaces the same tom engine', () => {
        const unmarkedPatch = { ...FACTORY_PATCH, pad6_calibrated_tom_engine: 0 };
        const cold = render(rate, [6], { patch: unmarkedPatch });
        const reopened = render(rate, [6], { patch: unmarkedPatch, precedingPatch: FACTORY_PATCH });
        expect(cold.peak).toBeGreaterThan(0);
        expect(cold.peak).toBeLessThan(render(rate, [6]).peak * 0.25);
        expect(reopened.digest).toBe(cold.digest);
    });

    it('keeps a reopened legacy kit audible after replacing the fresh factory kit', () => {
        const legacyPads = new Map([
            [6, { engineType: 'tom', tune: -6 }],
            [7, { engineType: 'tom', tune: 0 }],
            [8, { engineType: 'tom', tune: 6 }],
            [11, { engineType: 'shaker' }],
            [12, { engineType: 'perc-generic', tune: -3 }],
            [13, { engineType: 'perc-generic', tune: 3 }],
        ]);
        const legacy = projectToasterKitToNativePatch({
            deviceState: {
                version: 1,
                data: {
                    kit: {
                        name: 'Sourdough 808',
                        pads: Array.from({ length: 16 }, (_, index) => legacyPads.get(index)),
                    },
                },
            },
        });
        const old = render(rate, TARGET_PADS, { patch: legacy });
        expect(old.peak).toBeGreaterThan(0.1);
        expect(bodyPitch(render(rate, [12], { patch: legacy }).left, rate)).toBeGreaterThan(900);
        expect(render(rate, TARGET_PADS, { patch: legacy, precedingPatch: FACTORY_PATCH }).digest).toEqual(old.digest);
    });
});
