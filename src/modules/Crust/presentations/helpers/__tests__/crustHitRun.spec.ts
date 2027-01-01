import { describe, expect, it } from 'vitest';

import { type CrustAlgorithm, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { crustBandResponses } from '../crustBandResponses';
import {
    crustBandTakesDb,
    crustGainDb,
    crustHitFrame,
    crustHitRun,
    type CrustHitSettings,
    crustRecoveryMs,
} from '../crustHitRun';

/** Punchy with 80% transient link, five bands, mid/side. */
const punchyBus: CrustHitSettings = {
    ...DEFAULT_CRUST_PATCH,
    algorithm: 'punchy',
    channelLinkTransient: 80,
    multiBand: '5band',
    stereoMode: 'ms',
};
const wideband: CrustHitSettings = DEFAULT_CRUST_PATCH;
const centre = { frequencyHz: 200, pan: 0 };
const hardLeft = { frequencyHz: 200, pan: -45 };

const tenths = (value: number): number => Math.round(value * 10) / 10;
const decibels = (gain: number): number => 20 * Math.log10(gain);

describe('Crust hit run', () => {
    it('takes 5.8 dB in the band that holds a 200 Hz hit and 0.4 dB in the final stage', () => {
        const run = crustHitRun(punchyBus, centre, 48_000);

        const frame = crustHitFrame(run, 0);

        expect(crustBandTakesDb(frame).map(tenths)).toEqual([0, 0, -5.8, 0, 0]);
        expect(tenths(decibels(frame.finalGain))).toBe(-0.4);
    });

    it.each<[CrustAlgorithm, number]>([
        ['transparent', 314],
        ['punchy', 56],
        ['wall', 17],
    ])('has %s back within 1 dB after %i ms', (algorithm, expected) => {
        const run = crustHitRun({ ...punchyBus, algorithm }, centre, 48_000);

        expect(crustRecoveryMs(run)).toBe(expected);
    });

    it('leaves the bands alone in mid/side for a hit on one side, and takes all 6 dB at the end', () => {
        const run = crustHitRun(punchyBus, hardLeft, 48_000);

        const frame = crustHitFrame(run, 0);

        expect(frame.bandGains).toEqual([
            [1, 1],
            [1, 1],
            [1, 1],
            [1, 1],
            [1, 1],
        ]);
        expect(frame.finalGain).toBeCloseTo(0.5, 2);
        expect(crustGainDb(run, frame, run.hitResponses)).toBeCloseTo(-6.02, 1);
        expect(crustGainDb(run, frame, crustBandResponses(run.splitsHz, 48_000, 5_000))).toBeCloseTo(-6.02, 1);
    });

    it.each<CrustAlgorithm>(['transparent', 'punchy', 'wall'])(
        'lets the 20 ms final stage alone set the time of %s for that one-sided hit',
        (algorithm) => {
            const run = crustHitRun({ ...punchyBus, algorithm }, hardLeft, 48_000);

            // 1 - 0.5 e^(-t/20) passes 10^(-1/20) after 30.5 ms.
            expect(crustRecoveryMs(run)).toBe(31);
        }
    );

    it('releases a manual 100 ms as one time', () => {
        const run = crustHitRun({ ...wideband, releaseAuto: false, release: 100 }, centre, 48_000);

        // 1 - 0.5 e^(-t/100) passes 10^(-1/20) after 152.6 ms.
        expect(crustRecoveryMs(run)).toBe(153);
    });

    it('lets go later after a manual attack with a longer look-ahead, since the gain has been down longer', () => {
        const gainsOf = (settings: Partial<CrustHitSettings>): { inHit: number; after: number } => {
            const run = crustHitRun({ ...wideband, ...settings }, centre, 48_000);
            const gainAt = (ms: number): number => crustGainDb(run, crustHitFrame(run, ms), run.hitResponses);

            return { inHit: gainAt(-50), after: gainAt(50) };
        };

        const usual = gainsOf({});
        const longLookAhead = gainsOf({ lookahead: 8 });
        const slowAttack = gainsOf({ lookahead: 8, attackAuto: false, attack: 5 });

        // The gain has finished its way down before the hit comes out, so the hit itself reads the same.
        expect(slowAttack.inHit).toBeCloseTo(usual.inHit, 6);
        // An auto release is faster the further the gain sits under its average, which the earlier and longer
        // reduction has pulled down. A ramp holds the gain down less than a jump from the same place.
        expect(slowAttack.after).toBeLessThan(usual.after);
        expect(slowAttack.after).toBeGreaterThan(longLookAhead.after);
    });

    it('gives no time when the run ends with more than 1 dB still missing', () => {
        const run = crustHitRun({ ...wideband, releaseAuto: false, release: 1_000 }, centre, 48_000);

        expect(crustRecoveryMs(run)).toBeNull();
    });

    it('pulls the quiet channel halfway to the loud one at a 50% transient link', () => {
        const run = crustHitRun({ ...wideband, channelLinkTransient: 50 }, hardLeft, 48_000);

        const [bandGains] = crustHitFrame(run, 0).bandGains;

        expect(bandGains?.[0]).toBeCloseTo(0.5, 6);
        expect(bandGains?.[1]).toBeCloseTo(0.75, 6);
    });

    it('leaves the bands alone when the detector high-pass keeps the hit from them', () => {
        const run = crustHitRun(
            { ...punchyBus, stereoMode: 'stereo', scHpfEnabled: true, scHpfFreq: 200 },
            { frequencyHz: 60, pan: 0 },
            48_000
        );

        const frame = crustHitFrame(run, 0);

        expect(crustBandTakesDb(frame).map(tenths)).toEqual([0, 0, 0, 0, 0]);
        expect(frame.finalGain).toBeCloseTo(0.5, 2);
    });

    it('reads a run from 50 ms before the end of the hit to a second after it', () => {
        const run = crustHitRun(wideband, centre, 44_100);

        expect(run.frames).toHaveLength(1_051);
        expect(crustHitFrame(run, -400)).toBe(run.frames[0]);
        expect(crustHitFrame(run, 12.4)).toBe(run.frames[62]);
        expect(crustHitFrame(run, 4_000)).toBe(run.frames[1_050]);
    });
});
