import { describe, expect, it } from 'vitest';

import { padColorStyle } from '../padColorStyle';

describe('pad colours', () => {
    it('sets --pad to the drawn colour', () => {
        expect(padColorStyle('#e06060')).toEqual({ '--pad': '#9d3c38' });
    });
});
