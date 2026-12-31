import { describe, expect, it } from 'vitest';

import { crustBandResponses, crustBandSum, crustMagnitude } from '../crustBandResponses';

describe('Crust band responses', () => {
    it.each([25, 80, 200, 1_000, 2_000, 8_000, 15_000])('adds the bands back up to the level of %i Hz', (hz) => {
        const responses = crustBandResponses([32, 80, 2_000, 8_000], 48_000, hz);

        expect(crustMagnitude(crustBandSum(responses, [1, 1, 1, 1, 1]))).toBeCloseTo(1, 9);
    });

    it('refuses a gain for a band it has no response for', () => {
        const responses = crustBandResponses([], 48_000, 200);

        expect(() => crustBandSum(responses, [1, 1])).toThrow('Crust has no response for band 1');
    });
});
