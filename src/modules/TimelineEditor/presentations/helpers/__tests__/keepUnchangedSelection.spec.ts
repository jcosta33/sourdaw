import { describe, expect, it } from 'vitest';

import { keepUnchangedSelection } from '../keepUnchangedSelection';

describe('keepUnchangedSelection', () => {
    it('keeps the earlier array for the same beats in another order', () => {
        const previous = [2, 8];

        expect(keepUnchangedSelection(previous, [8, 2])).toBe(previous);
    });

    it('takes the new array when a beat listed twice hides a missing one', () => {
        const next = [2, 2, 8];

        expect(keepUnchangedSelection([2, 8, 5], next)).toBe(next);
    });

    it('takes the new array when a beat is listed more often than before', () => {
        const next = [2, 2, 8];

        expect(keepUnchangedSelection([2, 8], next)).toBe(next);
    });

    it('takes the new array when it swaps a repeat of one beat for another', () => {
        const next = [2, 8];

        expect(keepUnchangedSelection([2, 2], next)).toBe(next);
    });

    it('keeps an empty selection that is cleared again', () => {
        const previous: number[] = [];

        expect(keepUnchangedSelection(previous, [])).toBe(previous);
    });
});
