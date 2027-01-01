import { describe, expect, it } from 'vitest';

import { formatSeconds, speakSeconds } from '../knobValueText';

describe('a time in seconds', () => {
    it.each([
        [0.001, '1 ms'],
        [0.999, '999 ms'],
        [0.9996, '1.00 s'],
        [1.2, '1.20 s'],
    ])('prints %s s as %s', (seconds, printed) => {
        expect(formatSeconds(seconds)).toBe(printed);
    });

    it('is said in milliseconds, to the tenth a fine step moves', () => {
        expect(speakSeconds(1.2345)).toBe('1234.5 ms');
        expect(speakSeconds(0.34)).toBe('340 ms');
    });
});
