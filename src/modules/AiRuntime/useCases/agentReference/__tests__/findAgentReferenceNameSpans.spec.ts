import { describe, expect, it } from 'vitest';

import { findAgentReferenceNameSpans } from '../findAgentReferenceNameSpans';

describe('findAgentReferenceNameSpans number forms', () => {
    it('finds a single-word plural name as a number-form span when number forms are allowed', () => {
        expect(findAgentReferenceNameSpans('mute the drum', 'Drums', 'with-number-forms', [])).toEqual([
            { start: 9, end: 13, closeness: 'number-form' },
        ]);
    });

    it('finds nothing for that singular text when only exact forms are allowed', () => {
        expect(findAgentReferenceNameSpans('mute the drum', 'Drums', 'exact', [])).toEqual([]);
    });

    it('finds a multi-word name whose final word is in the other number', () => {
        expect(findAgentReferenceNameSpans('mute the lead vocal', 'Lead Vocals', 'with-number-forms', [])).toEqual([
            { start: 9, end: 19, closeness: 'number-form' },
        ]);
    });

    it('returns an indexed span and an unindexed span of one name in text order', () => {
        const spans = findAgentReferenceNameSpans('rename Kick to 02 Kick', '02 Kick', 'with-number-forms', [
            'Kick',
            'Snare',
        ]);

        expect(spans.map((span) => span.start)).toEqual([7, 15]);
    });

    it('keeps the indexed span before the unindexed one that starts with it', () => {
        expect(findAgentReferenceNameSpans('02, 02', '02 02', 'exact', [])).toEqual([
            { start: 0, end: 6, closeness: 'folded' },
            { start: 0, end: 2, closeness: 'without-index' },
            { start: 4, end: 6, closeness: 'without-index' },
        ]);
    });
});
