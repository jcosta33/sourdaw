import { describe, expect, it } from 'vitest';

import { getStepCellLook } from '../stepCellLook';

describe('getStepCellLook', () => {
    it.each([
        { isCurrent: true, beatStart: true, alternateBeat: true, stepIndex: 4, look: 'current' },
        { isCurrent: false, beatStart: true, alternateBeat: true, stepIndex: 4, look: 'beat-start' },
        { isCurrent: false, beatStart: true, alternateBeat: false, stepIndex: 0, look: 'plain' },
        { isCurrent: false, beatStart: false, alternateBeat: true, stepIndex: 5, look: 'alternate-beat' },
        { isCurrent: false, beatStart: false, alternateBeat: false, stepIndex: 1, look: 'plain' },
    ])('gives step $stepIndex (current $isCurrent) the $look look', ({ look, ...facts }) => {
        expect(getStepCellLook(facts)).toBe(look);
    });
});
