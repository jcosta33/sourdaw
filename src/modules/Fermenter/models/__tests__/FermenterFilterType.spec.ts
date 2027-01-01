import { describe, expect, it } from 'vitest';

import {
    filterModelName,
    filterTypeKeyNames,
    filterTypeNames,
    filterTypeTitle,
    filterUsesType,
} from '../FermenterFilterType';
import { FILTER_MODE_NAMES } from '../FermenterPatch';

describe('filter types', () => {
    it('are used by SVF and SEM alone', () => {
        expect([0, 1, 2, 3, 4, 5].filter(filterUsesType)).toEqual([0, 5]);
    });

    it('are named for what SEM does with them', () => {
        expect(filterTypeNames(5)).toEqual(['Low', 'Low notch', 'High notch', 'High']);
    });

    it('keep their usual names for every other model', () => {
        for (const model of [0, 1, 2, 3, 4]) {
            expect(filterTypeNames(model)).toEqual(FILTER_MODE_NAMES);
        }
    });

    it('follow the model the engine plays for a stored value', () => {
        expect(filterTypeNames(5.7)).toEqual(filterTypeNames(5));
        expect(filterUsesType(Number.NaN)).toBe(true);
    });

    it('are printed short on a key and in full on the picture', () => {
        expect(filterTypeKeyNames(0)).toEqual(['Low', 'High', 'Band', 'Notch']);
        expect(filterTypeKeyNames(5)).toEqual(['Low', 'Low notch', 'High notch', 'High']);
        expect([0, 1, 2, 3].map((mode) => filterTypeTitle(0, mode))).toEqual([
            'Low pass',
            'High pass',
            'Band pass',
            'Notch',
        ]);
        expect(filterTypeTitle(5, 1)).toBe('Low notch');
    });
});

describe('filter model names', () => {
    it('drop the word about each model’s character', () => {
        expect([0, 1, 2, 3, 4, 5].map(filterModelName)).toEqual(['SVF', 'Moog', 'Diode', 'Formant', 'MS-20', 'SEM']);
    });
});
