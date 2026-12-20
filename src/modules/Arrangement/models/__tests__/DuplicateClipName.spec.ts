import { describe, expect, it } from 'vitest';

import { nextDuplicateClipName } from '../DuplicateClipName';

describe('nextDuplicateClipName', () => {
    it('keeps the first copy name unchanged when it is free', () => {
        expect(nextDuplicateClipName('Drums', ['Drums'])).toBe('Drums (copy)');
        expect(nextDuplicateClipName('Drums', [])).toBe('Drums (copy)');
    });

    it('collapses a long legacy chain of trailing copy markers before numbering', () => {
        expect(
            nextDuplicateClipName('Drums (copy) (copy 2) (copy) (copy 9)', [
                'Drums',
                'Drums (copy)',
                'Drums (copy) (copy 2) (copy) (copy 9)',
            ])
        ).toBe('Drums (copy 2)');
    });

    it('chooses the lowest free number and reuses a gap', () => {
        expect(nextDuplicateClipName('Drums', ['Drums', 'Drums (copy)'])).toBe('Drums (copy 2)');
        expect(nextDuplicateClipName('Drums', ['Drums', 'Drums (copy)', 'Drums (copy 3)'])).toBe('Drums (copy 2)');
    });

    it('treats a user-named trailing suffix as an occupied copy slot', () => {
        expect(nextDuplicateClipName('Vocal (copy)', ['Vocal', 'Vocal (copy)', 'Vocal (copy 2)'])).toBe(
            'Vocal (copy 3)'
        );
    });

    it('leaves embedded or non-trailing copy text in the base', () => {
        expect(nextDuplicateClipName('Take (copy) intro', ['Take (copy) intro'])).toBe('Take (copy) intro (copy)');
    });

    it('treats duplicate and legacy same-name clips as collisions', () => {
        expect(
            nextDuplicateClipName('Drums (copy)', [
                'Drums',
                'Drums (copy)',
                'Drums (copy)',
                'Drums (copy 2)',
                'Drums (copy 2)',
            ])
        ).toBe('Drums (copy 3)');
    });

    it('compares names case-sensitively', () => {
        expect(nextDuplicateClipName('Drums', ['drums', 'drums (copy)', 'Drums (COPY)'])).toBe('Drums (copy)');
    });

    it('keeps scanning numbered slots without a fixed cap', () => {
        const existing = ['Drums', 'Drums (copy)'];
        for (let number = 2; number <= 20; number += 1) {
            existing.push(`Drums (copy ${number})`);
        }

        expect(nextDuplicateClipName('Drums', existing)).toBe('Drums (copy 21)');
    });

    it('keeps the whole source name as the base when stripping would leave nothing', () => {
        expect(nextDuplicateClipName(' (copy)', [' (copy)'])).toBe(' (copy) (copy)');
        expect(nextDuplicateClipName(' (copy)', [' (copy)', ' (copy) (copy)'])).toBe(' (copy) (copy 2)');
    });

    it('reads the existing names without mutating them', () => {
        const existing = ['Drums', 'Drums (copy)'];
        const snapshot = [...existing];

        expect(nextDuplicateClipName('Drums', existing)).toBe('Drums (copy 2)');
        expect(nextDuplicateClipName('Drums', existing)).toBe('Drums (copy 2)');
        expect(existing).toEqual(snapshot);

        const existingSet = new Set(['Drums', 'Drums (copy)']);
        expect(nextDuplicateClipName('Drums', existingSet)).toBe('Drums (copy 2)');
        expect([...existingSet]).toEqual(['Drums', 'Drums (copy)']);
    });
});
