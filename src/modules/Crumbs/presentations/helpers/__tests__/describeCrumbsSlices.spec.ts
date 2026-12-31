import { describe, expect, it } from 'vitest';

import { crumbsEnvelopeLevel } from '../crumbsEnvelopeLevel';
import { CRUMBS_KEYS } from '../describeCrumbsKeys';
import { describeCrumbsPlayhead, describeCrumbsSlice, describeCrumbsSlicePicture } from '../describeCrumbsSlices';

const envelope = { attack: 0.01, hold: 0.1, decay: 0.5, sustain: 0.25, release: 0.1 };

describe('crumbsEnvelopeLevel', () => {
    it('rises over the attack, holds at full, then falls to the sustain level', () => {
        expect(crumbsEnvelopeLevel(envelope, 0)).toBe(0);
        expect(crumbsEnvelopeLevel(envelope, 0.005)).toBeGreaterThan(0.9);
        expect(crumbsEnvelopeLevel(envelope, 0.01)).toBe(1);
        expect(crumbsEnvelopeLevel(envelope, 0.109)).toBe(1);
        expect(crumbsEnvelopeLevel(envelope, 0.2)).toBeGreaterThan(0.25);
        expect(crumbsEnvelopeLevel(envelope, 0.2)).toBeLessThan(1);
        expect(crumbsEnvelopeLevel(envelope, 5)).toBe(0.25);
    });

    it('reads a decay of no length as the sustain level', () => {
        expect(crumbsEnvelopeLevel({ ...envelope, hold: 0, decay: 0 }, 0.02)).toBe(0.25);
    });
});

describe('describeCrumbsPlayhead', () => {
    it('is nowhere while nothing plays or past the end of the sample', () => {
        expect(describeCrumbsPlayhead(0, 1600)).toBeNull();
        expect(describeCrumbsPlayhead(1600, 1600)).toBeNull();
    });

    it('stands in the lane of the slice that holds the frame', () => {
        expect(describeCrumbsPlayhead(650, 1600)).toEqual({ slice: 6, percent: ((6 * 73 + 2.5 + 34) / 1168) * 100 });
    });
});

describe('describeCrumbsSlice', () => {
    it('names the slice, its key and its times', () => {
        expect(describeCrumbsSlice(6, 222705, 44100)).toBe('Slice 7, F♯2, 1.89 to 2.21 s');
        expect(describeCrumbsSlice(15, 222705, 44100)).toBe('Slice 16, D♯3, 4.73 to 5.05 s');
    });
});

describe('describeCrumbsSlicePicture', () => {
    const sample = { peaks: [-0.5, 1, -0.5, 1], frameCount: 3200, sampleRate: 1000, envelope, tune: 0 };

    it('cuts the sample into sixteen pieces and hears neighbours in two tones', () => {
        const picture = describeCrumbsSlicePicture(sample);

        expect(picture.recorded.match(/Z/gu)).toHaveLength(16);
        expect(picture.even.match(/Z/gu)).toHaveLength(8);
        expect(picture.odd.match(/Z/gu)).toHaveLength(8);
        // Full scale stands 112 units above the middle line.
        expect(picture.recorded).toContain('M2.5 64.00H3.5');
    });

    it('starts the envelope anew in every piece', () => {
        const { even } = describeCrumbsSlicePicture(sample);
        const [first, second] = even.split('Z');

        expect(first?.match(/ [\d.]+H/gu)).toEqual(second?.match(/ [\d.]+H/gu));
    });

    it('lets a slice tuned down last longer, so the envelope falls further in it', () => {
        expect(describeCrumbsSlicePicture({ ...sample, tune: -12 }).even).not.toBe(
            describeCrumbsSlicePicture(sample).even
        );
    });

    it('draws nothing without peaks', () => {
        expect(describeCrumbsSlicePicture({ ...sample, peaks: [] })).toEqual({ recorded: '', even: '', odd: '' });
    });
});

describe('CRUMBS_KEYS', () => {
    it('lays sixteen keys from C2 and leaves the key cut off at the edge unnamed', () => {
        expect(CRUMBS_KEYS.black).toEqual([1, 3, 6, 8, 10, 13, 15]);
        expect(CRUMBS_KEYS.white.map((key) => key.name)).toEqual([
            'C2',
            'D',
            'E',
            'F',
            'G',
            'A',
            'B',
            'C3',
            'D',
            null,
        ]);
    });
});
