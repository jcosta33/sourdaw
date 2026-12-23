import { describe, expect, it } from 'vitest';

import { countTrackNotesCodePoints, MAX_TRACK_NOTES_LENGTH } from '../trackNotesLimits';

describe('countTrackNotesCodePoints', () => {
    it('counts empty, ASCII, and BMP non-ASCII strings by code point', () => {
        expect(countTrackNotesCodePoints('')).toBe(0);
        expect(countTrackNotesCodePoints('abc')).toBe(3);
        expect(countTrackNotesCodePoints('é中')).toBe(2);
    });

    it('counts astral surrogate pairs as single code points around the limit', () => {
        expect(countTrackNotesCodePoints('🎵'.repeat(1500))).toBe(1500);
        expect(countTrackNotesCodePoints('🎵'.repeat(MAX_TRACK_NOTES_LENGTH))).toBe(2000);
        expect(countTrackNotesCodePoints('🎵'.repeat(MAX_TRACK_NOTES_LENGTH + 1))).toBe(2001);
        expect(countTrackNotesCodePoints('a🎵b')).toBe(3);
    });

    it('counts lone and malformed surrogates one code unit at a time', () => {
        expect(countTrackNotesCodePoints('\uD800')).toBe(1);
        expect(countTrackNotesCodePoints('\uDC00')).toBe(1);
        expect(countTrackNotesCodePoints('\uDC00\uD800')).toBe(2);
        expect(countTrackNotesCodePoints('\uD83C\uD83C\uDFB5')).toBe(2);
    });
});
