import { describe, expect, it } from 'vitest';

import { DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { crustHitRun, type CrustHitSettings } from '../crustHitRun';
import { crustFieldDirection, crustFieldGains } from '../crustStereoField';

const punchyBus: CrustHitSettings = {
    ...DEFAULT_CRUST_PATCH,
    algorithm: 'punchy',
    channelLinkTransient: 80,
    multiBand: '5band',
    stereoMode: 'ms',
};

const tenths = (gain: number): number => Math.round(200 * Math.log10(gain)) / 10;

describe('Crust stereo field', () => {
    it('takes 6.0 dB from the mid and 3.6 dB from the side of a centred 200 Hz hit', () => {
        const [atHit] = crustFieldGains(crustHitRun(punchyBus, { frequencyHz: 200, pan: 0 }, 48_000));

        expect(atHit?.gains.map(tenths)).toEqual([-6, -3.6]);
    });

    it('reads the field at the hit and 25, 50, 100 and 200 ms after it', () => {
        const readings = crustFieldGains(crustHitRun(punchyBus, { frequencyHz: 200, pan: -45 }, 48_000));

        // Only the 20 ms final stage works on this hit, on both channels alike: 1 - 0.5 e^(-t/20).
        const expected = [
            [0, 0.5],
            [25, 0.8567],
            [50, 0.959],
            [100, 0.9966],
            [200, 1],
        ] as const;
        expect(readings.map((reading) => reading.ms)).toEqual(expected.map(([ms]) => ms));
        for (const [index, [, gain]] of expected.entries()) {
            expect(readings[index]?.gains[0]).toBeCloseTo(gain, 2);
            expect(readings[index]?.gains[1]).toBeCloseTo(gain, 2);
        }
    });

    it('scales mid and side by their own gains in mid/side', () => {
        const moved = crustFieldDirection('ms', [0.5, 0.8], { mid: 0.6, side: 0.8 });

        expect(moved.mid).toBeCloseTo(0.3, 9);
        expect(moved.side).toBeCloseTo(0.64, 9);
    });

    it('moves a centred sound towards the channel that loses less in stereo', () => {
        // Ahead is half in each channel: 0.25 left and 0.5 right once left loses half.
        expect(crustFieldDirection('stereo', [0.5, 1], { mid: 1, side: 0 })).toEqual({ mid: 0.75, side: 0.25 });
    });

    it('keeps a sound that is in one channel where it is in stereo', () => {
        expect(crustFieldDirection('stereo', [0.5, 1], { mid: 1, side: -1 })).toEqual({ mid: 0.5, side: -0.5 });
    });
});
