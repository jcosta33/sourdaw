import { describe, expect, it } from 'vitest';

import { getMeterAtBeat } from '../getMeterAtBeat';

const threeFourProject = { changes: [], defaultNumerator: 3, defaultDenominator: 4 };
const sixEightFromBeat6 = { ...threeFourProject, changes: [{ id: 'ts-1', beat: 6, numerator: 6, denominator: 8 }] };

const rows = [
    { name: 'the project meter with no changes', meter: threeFourProject, beat: 40, expected: '3/4' },
    { name: 'the project meter before the first change', meter: sixEightFromBeat6, beat: 5.5, expected: '3/4' },
    { name: 'the changed meter on the change itself', meter: sixEightFromBeat6, beat: 6, expected: '6/8' },
    { name: 'a hair under the change snaps onto it', meter: sixEightFromBeat6, beat: 6 - 1e-9, expected: '6/8' },
];

describe('getMeterAtBeat', () => {
    it.each(rows)('reads $name', ({ meter, beat, expected }) => {
        const { numerator, denominator } = getMeterAtBeat({ ...meter, beat });

        expect(`${String(numerator)}/${String(denominator)}`).toBe(expected);
    });
});
