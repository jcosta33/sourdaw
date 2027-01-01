import { describe, expect, it } from 'vitest';

import { type CrustPatch } from '../../../models/CrustPatch';
import { crustDitherFade, crustDitherNoiseDb } from '../crustDitherFade';

const fade = (dither: CrustPatch['dither'], outputBitDepth: CrustPatch['outputBitDepth'] = 24) =>
    crustDitherFade({ dither, outputBitDepth }, 48_000);

describe('Crust dither fade', () => {
    it('fades 96 bars from full scale to -200 dB and leaves them untouched with dither off', () => {
        const bars = fade('off');

        expect(bars).toHaveLength(96);
        for (const [index, bar] of bars.entries()) {
            expect(bar.inputDb).toBeCloseTo((-200 * index) / 95, 9);
            expect(bar.outputDb).toBeCloseTo(bar.inputDb, 4);
            expect(bar.toneDb).toBe(bar.outputDb);
        }
    });

    it("ends in the noise of the engine's own random sequence at 16 bits", () => {
        const bars = fade('tpdf16');

        // Counted from the 32-bit xorshift seeded with 0xDEADBEEF: 6, 10, 9, 13, 10 and 16 of each bar's 48 samples
        // round to one step of 2^-15, so each level is 10 log10(2 n / 48) - 90.309.
        const expected = [-96.33, -94.111, -94.569, -92.972, -94.111, -92.07];
        const quiet = bars.slice(88, 94);
        expect(quiet.map((bar) => bar.outputDb)).toEqual(expected.map((db): unknown => expect.closeTo(db, 3)));
        expect(quiet.map((bar) => bar.toneDb)).toEqual(quiet.map((bar) => bar.inputDb));
    });

    it('takes the bit depth a TPDF choice names over the stored one', () => {
        // The last bar rounds 12 of its 48 samples to one step of 2^-23.
        expect(fade('tpdf24', 16).at(-1)?.outputDb).toBeCloseTo(-141.484, 3);
    });

    it.each<CrustPatch['dither']>(['powr1', 'powr2', 'powr3'])(
        'gives %s the same noise as TPDF at the chosen depth',
        (dither) => {
            expect(fade(dither, 16)).toEqual(fade('tpdf16'));
        }
    );

    it('keeps a full-scale tone at 0 dB with no noise above it', () => {
        const [first] = fade('tpdf16');

        expect(first?.outputDb).toBeCloseTo(0, 2);
        expect(first?.toneDb).toBe(first?.outputDb);
    });

    it.each<[CrustPatch['outputBitDepth'], number]>([
        [16, -93],
        [24, -141],
        [32, -190],
    ])('leaves %i-bit silence with noise at %i dB', (bitDepth, expected) => {
        expect(Math.round(crustDitherNoiseDb(bitDepth, 48_000))).toBe(expected);
    });
});
