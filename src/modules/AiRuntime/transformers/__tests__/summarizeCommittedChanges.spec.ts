import { describe, expect, it } from 'vitest';

import { summarizeCommittedChanges } from '../summarizeCommittedChanges';

const muted = { name: 'Bass', detail: 'Muted', statesValue: true };
const centred = { name: 'Keys', detail: 'Pan C', statesValue: true };

describe('summarizeCommittedChanges', () => {
    it('reads a single change as itself', () => {
        expect(summarizeCommittedChanges([muted], 1)).toEqual(muted);
    });

    it('counts several changes', () => {
        expect(summarizeCommittedChanges([muted, centred], 2)).toEqual({
            name: null,
            detail: '2 changes',
            statesValue: false,
        });
    });

    it.each([
        [1, '1 change'],
        [3, '3 changes'],
    ])('counts %i commands the history holds no entry for', (commandCount, detail) => {
        expect(summarizeCommittedChanges([], commandCount)).toEqual({ name: null, detail, statesValue: false });
    });
});
