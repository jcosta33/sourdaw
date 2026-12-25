import { describe, expect, it } from 'vitest';

import { type FermenterEffectValues } from '../FermenterEffectChain';
import {
    chorusDelayMs,
    compressorLevelDb,
    delayPulses,
    distortionOutput,
    phaserLevelDb,
    voiceDriveOutput,
} from '../FermenterEffectResponse';
import { DEFAULT_PATCH } from '../FermenterPatch';

// Measured by `crates/daw-dsp/tests/fermenter_effects_model.rs` from the engine's own effects and voice.
import fixture from './fixtures/fermenterEffectsEngine.json';

const values = (overrides: Partial<FermenterEffectValues>): FermenterEffectValues => ({
    ...DEFAULT_PATCH,
    ...overrides,
});

/** The largest distance between the calculation and the engine. */
function furthest(calculated: readonly number[], engine: readonly number[]): number {
    expect(calculated).toHaveLength(engine.length);
    return engine.reduce((worst, expected, at) => Math.max(worst, Math.abs((calculated[at] ?? 0) - expected)), 0);
}

describe('the effect pictures against the sound engine', () => {
    it.each(fixture.voice)('voice drive $drive', ({ drive, inputs, outputs }) => {
        const set = values({ voiceDrive: drive });
        const calculated = inputs.map((input) => voiceDriveOutput(input, set));

        expect(furthest(calculated, outputs)).toBeLessThan(1e-4);
    });

    it.each(fixture.distortion)('distortion drive $drive, tone $tone, mix $mix', (measured) => {
        const set = values({ distDrive: measured.drive, distTone: measured.tone, distMix: measured.mix });
        const calculated = measured.inputs.map((input) => distortionOutput(input, set));

        expect(furthest(calculated, measured.outputs)).toBeLessThan(1e-4);
    });

    it.each(fixture.compressor)('compressor $threshold dB, $ratio:1, mix $mix', (measured) => {
        const set = values({ compThreshold: measured.threshold, compRatio: measured.ratio, compMix: measured.mix });
        const calculated = measured.inputsDb.map((input) => compressorLevelDb(input, set));

        expect(furthest(calculated, measured.outputsDb)).toBeLessThan(0.05);
    });

    it.each(fixture.delay)('delay $time ms, feedback $feedback, mix $mix', ({ time, feedback, mix, pulses }) => {
        const calculated = delayPulses(values({ delayTime: time, delayFeedback: feedback, delayMix: mix }), 2000);

        expect(
            furthest(
                calculated.map((pulse) => pulse.ms),
                pulses.map((pulse) => pulse.ms)
            )
        ).toBeLessThan(0.05);
        expect(
            furthest(
                calculated.map((pulse) => pulse.level),
                pulses.map((pulse) => pulse.level)
            )
        ).toBeLessThan(1e-4);
    });

    it.each(fixture.chorus)('chorus $rate Hz, depth $depth', ({ rate, depth, atSeconds, leftMs, rightMs }) => {
        const set = values({ chorusRate: rate, chorusDepth: depth, chorusMix: 1 });

        for (const [side, engine] of [
            ['left', leftMs],
            ['right', rightMs],
        ] as const) {
            const calculated = atSeconds.map((seconds) => chorusDelayMs(seconds, side, set));
            expect(furthest(calculated, engine)).toBeLessThan(0.1);
        }
    });

    it.each(fixture.phaser)('phaser depth $depth, mix $mix', ({ depth, mix, frequencies, levelsDb }) => {
        const set = values({ phaserDepth: depth, phaserMix: mix });
        const calculated = frequencies.map((frequency) => phaserLevelDb(frequency, set));
        // Deep in a notch two nearly equal signals cancel, so the levels are compared down to -30 dB.
        const floor = (level: number): number => Math.max(-30, level);

        expect(furthest(calculated.map(floor), levelsDb.map(floor))).toBeLessThan(0.2);
    });
});
