import { describe, expect, it } from 'vitest';

import { formatSetlistDuration } from '../formatSetlistDuration';
import { isValidSetlistDuration, MAX_SETLIST_ITEM_DURATION_SECONDS } from '../isValidSetlistDuration';
import { parseSetlistDuration } from '../parseSetlistDuration';

describe('setlistDuration', () => {
    describe('isValidSetlistDuration', () => {
        it('accepts zero, positive values, and the 24-hour maximum', () => {
            expect(isValidSetlistDuration(0)).toBe(true);
            expect(isValidSetlistDuration(125)).toBe(true);
            expect(isValidSetlistDuration(MAX_SETLIST_ITEM_DURATION_SECONDS)).toBe(true);
        });

        it('rejects negatives, non-integers, non-finite numbers, and values above the maximum', () => {
            expect(isValidSetlistDuration(-1)).toBe(false);
            expect(isValidSetlistDuration(1.5)).toBe(false);
            expect(isValidSetlistDuration(Number.NaN)).toBe(false);
            expect(isValidSetlistDuration(Number.POSITIVE_INFINITY)).toBe(false);
            expect(isValidSetlistDuration(Number.NEGATIVE_INFINITY)).toBe(false);
            expect(isValidSetlistDuration(MAX_SETLIST_ITEM_DURATION_SECONDS + 1)).toBe(false);
        });
    });

    describe('formatSetlistDuration', () => {
        it('formats whole and fractional seconds as m:ss with padded seconds', () => {
            expect(formatSetlistDuration(0)).toBe('0:00');
            expect(formatSetlistDuration(5)).toBe('0:05');
            expect(formatSetlistDuration(125.9)).toBe('2:05');
            expect(formatSetlistDuration(3661)).toBe('61:01');
        });

        it('clamps negative, NaN, and Infinity values to 0:00', () => {
            expect(formatSetlistDuration(-40)).toBe('0:00');
            expect(formatSetlistDuration(Number.NaN)).toBe('0:00');
            expect(formatSetlistDuration(Number.POSITIVE_INFINITY)).toBe('0:00');
            expect(formatSetlistDuration(Number.NEGATIVE_INFINITY)).toBe('0:00');
        });
    });

    describe('parseSetlistDuration', () => {
        it('parses m:ss and mm:ss values including 0:00, leading zeros, and trimmed whitespace', () => {
            expect(parseSetlistDuration('0:00')).toBe(0);
            expect(parseSetlistDuration('00:05')).toBe(5);
            expect(parseSetlistDuration('2:05')).toBe(125);
            expect(parseSetlistDuration('  12:34  ')).toBe(754);
            expect(parseSetlistDuration('1440:00')).toBe(MAX_SETLIST_ITEM_DURATION_SECONDS);
        });

        it('parses plain integer seconds including 0, leading zeros, and the maximum', () => {
            expect(parseSetlistDuration('0')).toBe(0);
            expect(parseSetlistDuration('08')).toBe(8);
            expect(parseSetlistDuration('8')).toBe(8);
            expect(parseSetlistDuration(' 180 ')).toBe(180);
            expect(parseSetlistDuration(String(MAX_SETLIST_ITEM_DURATION_SECONDS))).toBe(
                MAX_SETLIST_ITEM_DURATION_SECONDS
            );
        });

        it('rejects empty, out-of-range, and malformed inputs', () => {
            expect(parseSetlistDuration('')).toBeNull();
            expect(parseSetlistDuration('   ')).toBeNull();
            expect(parseSetlistDuration('-5')).toBeNull();
            expect(parseSetlistDuration('+5')).toBeNull();
            expect(parseSetlistDuration('1e2')).toBeNull();
            expect(parseSetlistDuration('-0:05')).toBeNull();
            expect(parseSetlistDuration('1.5')).toBeNull();
            expect(parseSetlistDuration('1:5')).toBeNull();
            expect(parseSetlistDuration('1:60')).toBeNull();
            expect(parseSetlistDuration('1:02:03')).toBeNull();
            expect(parseSetlistDuration('abc')).toBeNull();
            expect(parseSetlistDuration('99999999999999999999:00')).toBeNull();
            expect(parseSetlistDuration(String(MAX_SETLIST_ITEM_DURATION_SECONDS + 1))).toBeNull();
            expect(parseSetlistDuration('1440:01')).toBeNull();
        });
    });
});
