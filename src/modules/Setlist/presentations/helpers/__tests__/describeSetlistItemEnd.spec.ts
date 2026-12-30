import { describe, expect, it } from 'vitest';

import { describeSetlistItemEnd } from '../describeSetlistItemEnd';

const SONG = { estimatedDuration: 180, autoStop: false, gapSeconds: 2, autoAdvance: true, isLast: false };

describe('describeSetlistItemEnd', () => {
    it.each([
        ['a song with no duration', { estimatedDuration: 0, autoStop: true }, 'Plays on'],
        ['a negative duration on the last song', { estimatedDuration: -1, isLast: true }, 'Plays on'],
        ['auto-stop with auto-advance on', { autoStop: true }, 'Stops at the end'],
        ['auto-stop with auto-advance off', { autoStop: true, autoAdvance: false }, 'Stops at the end'],
        ['auto-advance with a gap', {}, 'Goes on after 2 s'],
        ['auto-advance with no gap', { gapSeconds: 0 }, 'Goes on at once'],
        ['auto-advance with a negative gap', { gapSeconds: -3 }, 'Goes on at once'],
        ['auto-advance on the last song', { isLast: true }, 'Stops at the end'],
        ['auto-advance off', { autoAdvance: false }, 'Plays on'],
        ['auto-advance off on the last song', { autoAdvance: false, isLast: true }, 'Plays on'],
    ])('for %s says what playback does', (_case, overrides, sentence) => {
        expect(describeSetlistItemEnd({ ...SONG, ...overrides })).toBe(sentence);
    });
});
