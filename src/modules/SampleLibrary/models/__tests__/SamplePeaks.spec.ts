import { describe, expect, it } from 'vitest';

import { readSamplePeaks } from '../SamplePeaks';

describe('readSamplePeaks', () => {
    it('takes the loudest magnitude of each slice across the channels', () => {
        const left = Float32Array.from([0.25, -0.5, 0, 0]);
        const right = Float32Array.from([0, 0, -0.75, 0.125]);

        expect(readSamplePeaks([left, right], 2)).toEqual([0.5, 0.75]);
    });

    it('reads silence where there are no channels', () => {
        expect(readSamplePeaks([], 3)).toEqual([0, 0, 0]);
    });
});
