import { describe, expect, it } from 'vitest';

import { findLevainDevice } from '../findLevainDevice';

function device(id: string, type: string): { id: string; type: string } {
    return { id, type };
}

describe('findLevainDevice', () => {
    it('returns the first Levain device on the chain', () => {
        const first = device('first', 'levain');
        const second = device('second', 'levain');

        expect(findLevainDevice([device('eq', 'builtin-eq'), first, second])).toBe(first);
    });

    it('returns undefined for an empty chain', () => {
        expect(findLevainDevice([])).toBeUndefined();
    });

    it.each([
        'builtin-eq',
        'toaster',
        'external-plugin',
        '',
        'Levain',
        'LEVAIN',
        'levain ',
        'constructor',
        '__proto__',
    ])('does not take %j for Levain', (type) => {
        expect(findLevainDevice([device('d', type)])).toBeUndefined();
    });
});
