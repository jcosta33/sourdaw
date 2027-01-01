import { describe, expect, it } from 'vitest';

import { formatMusicalLength } from '../formatMusicalLength';
import { formatMusicalPosition } from '../formatMusicalPosition';
import { measureMusicalLength } from '../measureMusicalLength';

const fourFour = { changes: [], defaultNumerator: 4, defaultDenominator: 4 };

describe('musical position queries', () => {
    it('format through the given 4/4 meter', () => {
        expect(formatMusicalPosition({ ...fourFour, beat: 31.666666666666668 })).toBe('8.4.3');
        expect(
            formatMusicalLength({ ...fourFour, startBeat: 31.666666666666668, lengthBeats: 3.874666666666304 })
        ).toBe('0.3.3');
    });

    it('reads a span crossing different beat units in quarter notes', () => {
        const changed = { ...fourFour, changes: [{ id: 'ts-1', beat: 6, numerator: 7, denominator: 8 }] };

        expect(formatMusicalLength({ ...changed, startBeat: 4, lengthBeats: 4 })).toBe('4 quarter notes');
        expect(formatMusicalLength({ ...changed, startBeat: 5.5, lengthBeats: 1 })).toBe('1 quarter note');
        expect(formatMusicalLength({ ...changed, startBeat: 4, lengthBeats: 2 })).toBe('0.2.0');
        expect(formatMusicalLength({ ...changed, startBeat: 6, lengthBeats: 2 })).toBe('0.4.0');
    });

    it('keeps beat units when the numerator alone changes', () => {
        const changed = { ...fourFour, changes: [{ id: 'ts-1', beat: 6, numerator: 3, denominator: 4 }] };

        expect(formatMusicalLength({ ...changed, startBeat: 4, lengthBeats: 4 })).toBe('0.4.0');
    });

    it('reads a fractional span in quarter notes even when the original unit returns', () => {
        const changed = {
            ...fourFour,
            changes: [
                { id: 'ts-1', beat: 6, numerator: 7, denominator: 8 },
                { id: 'ts-2', beat: 7, numerator: 4, denominator: 4 },
            ],
        };

        expect(formatMusicalLength({ ...changed, startBeat: 4, lengthBeats: 4.5 })).toBe('4.5 quarter notes');
    });

    it('follow the default meter', () => {
        const threeFour = { ...fourFour, defaultNumerator: 3 };

        expect(formatMusicalPosition({ ...threeFour, beat: 9 })).toBe('4.1.1');
        expect(formatMusicalLength({ ...threeFour, startBeat: 0, lengthBeats: 9 })).toBe('3.0.0');
    });

    it('follow a meter change in the map', () => {
        const changed = { ...fourFour, changes: [{ id: 'ts-1', beat: 8, numerator: 3, denominator: 4 }] };

        expect(formatMusicalPosition({ ...changed, beat: 11 })).toBe('4.1.1');
        expect(formatMusicalLength({ ...changed, startBeat: 8, lengthBeats: 6 })).toBe('2.0.0');
        expect(measureMusicalLength({ ...changed, startBeat: 8, lengthBeats: 6 })).toEqual({
            bars: 2,
            beats: 0,
            sixteenths: 0,
        });
    });
});
