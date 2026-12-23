import { describe, expect, it } from 'vitest';

import { countCodePoints } from '../countCodePoints';
import { MAX_TRACK_NOTES_LENGTH } from '../trackNotesLimits';

describe('countCodePoints', () => {
    it('counts empty, ASCII, and BMP non-ASCII strings by code point', () => {
        expect(countCodePoints('')).toBe(0);
        expect(countCodePoints('abc')).toBe(3);
        expect(countCodePoints('é中')).toBe(2);
    });

    it('counts astral surrogate pairs as single code points around plane and limit boundaries', () => {
        expect(countCodePoints('\uFFFFa')).toBe(2);
        expect(countCodePoints('\u{10000}')).toBe(1);
        expect(countCodePoints('🎵'.repeat(1500))).toBe(1500);
        expect(countCodePoints('🎵'.repeat(MAX_TRACK_NOTES_LENGTH))).toBe(2000);
        expect(countCodePoints('🎵'.repeat(MAX_TRACK_NOTES_LENGTH + 1))).toBe(2001);
        expect(countCodePoints('a🎵b')).toBe(3);
    });

    it('counts lone and malformed surrogates one code unit at a time', () => {
        expect(countCodePoints('\uD800')).toBe(1);
        expect(countCodePoints('\uDC00')).toBe(1);
        expect(countCodePoints('\uD800a')).toBe(2);
        expect(countCodePoints('\uDC00\uD800')).toBe(2);
        expect(countCodePoints('\uD83C\uD83C\uDFB5')).toBe(2);
    });
});
