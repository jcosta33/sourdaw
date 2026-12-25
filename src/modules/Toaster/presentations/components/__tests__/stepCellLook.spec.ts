import { describe, expect, it } from 'vitest';

import { getStepCellLook } from '../stepCellLook';

describe('getStepCellLook', () => {
    it.each([
        { isCurrent: true, alternateBeat: true, stepIndex: 4, look: 'current' },
        { isCurrent: false, alternateBeat: true, stepIndex: 4, look: 'alternate-beat' },
        { isCurrent: false, alternateBeat: false, stepIndex: 0, look: 'plain' },
        { isCurrent: false, alternateBeat: true, stepIndex: 5, look: 'alternate-beat' },
        { isCurrent: false, alternateBeat: false, stepIndex: 1, look: 'plain' },
    ])('gives step $stepIndex (current $isCurrent) the $look look', ({ look, ...facts }) => {
        expect(getStepCellLook(facts)).toBe(look);
    });
});
