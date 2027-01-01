import { describe, expect, it } from 'vitest';

import { describeSetlistItemEnd } from '../describeSetlistItemEnd';

const SONG = {
    estimatedDuration: 180,
    autoStop: false,
    gapSeconds: 2,
    autoAdvance: true,
    isLast: false,
    endPassed: false,
    blockedByLoop: false,
};

describe('describeSetlistItemEnd', () => {
    it.each([
        ['a song with no duration', { estimatedDuration: 0, autoStop: true }, 'Plays on'],
        ['a song with no duration even when past its end', { estimatedDuration: 0, endPassed: true }, 'Plays on'],
        ['a song with no duration even when looped', { estimatedDuration: 0, blockedByLoop: true }, 'Plays on'],
        ['a negative duration on the last song', { estimatedDuration: -1, isLast: true }, 'Plays on'],
        ['past its end with auto-stop on', { endPassed: true, autoStop: true }, 'Past its end'],
        ['past its end with auto-advance and gap', { endPassed: true, autoAdvance: true }, 'Past its end'],
        [
            'past its end with auto-advance on the last song',
            { endPassed: true, autoAdvance: true, isLast: true },
            'Past its end',
        ],
        ['past its end with auto-advance off', { endPassed: true, autoAdvance: false }, 'Past its end'],
        ['past its end even when blocked by loop', { endPassed: true, blockedByLoop: true }, 'Past its end'],
        ['blocked by loop with auto-stop on', { blockedByLoop: true, autoStop: true }, 'Loops'],
        ['blocked by loop with auto-advance and gap', { blockedByLoop: true, autoAdvance: true }, 'Loops'],
        [
            'blocked by loop with auto-advance on the last song',
            { blockedByLoop: true, autoAdvance: true, isLast: true },
            'Loops',
        ],
        ['blocked by loop with auto-advance off', { blockedByLoop: true, autoAdvance: false }, 'Loops'],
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
