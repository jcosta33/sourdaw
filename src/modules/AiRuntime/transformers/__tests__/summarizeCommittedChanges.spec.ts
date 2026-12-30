import { describe, expect, it } from 'vitest';

import { summarizeCommittedChanges } from '../summarizeCommittedChanges';

describe('summarizeCommittedChanges', () => {
    it('reads a single change as itself', () => {
        expect(summarizeCommittedChanges(['Bass, Muted'], 1)).toBe('Bass, Muted');
    });

    it('counts several changes', () => {
        expect(summarizeCommittedChanges(['Bass, Muted', 'Keys, Pan C'], 2)).toBe('2 changes');
    });

    it.each([
        [1, '1 change'],
        [3, '3 changes'],
    ])('counts %i commands the history holds no entry for', (commandCount, summary) => {
        expect(summarizeCommittedChanges([], commandCount)).toBe(summary);
    });
});
