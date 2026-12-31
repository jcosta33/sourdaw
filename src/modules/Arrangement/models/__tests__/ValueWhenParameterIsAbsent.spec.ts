import { describe, expect, it } from 'vitest';

import { valueWhenParameterIsAbsent } from '../ValueWhenParameterIsAbsent';

type BandCase = { held: string; paramId: string; saved: Record<string, number>; expected: number | undefined };

describe('valueWhenParameterIsAbsent for a Bacteria band', () => {
    it.each<BandCase>([
        { held: 'the device-wide value', paramId: 'band0_drive', saved: { drive: 60 }, expected: 60 },
        { held: 'it in the last band too', paramId: 'band5_drive', saved: { drive: 60 }, expected: 60 },
        { held: 'it within that parameter’s range', paramId: 'band0_drive', saved: { drive: 500 }, expected: 100 },
        { held: 'the default without one', paramId: 'band0_drive', saved: {}, expected: 25 },
        { held: 'the default over a non-number', paramId: 'band0_drive', saved: { drive: NaN }, expected: 25 },
        { held: 'nothing past the last band', paramId: 'band6_drive', saved: { drive: 60 }, expected: undefined },
    ])('gives $held', ({ paramId, saved, expected }) => {
        expect(valueWhenParameterIsAbsent({ type: 'bacteria', parameterValues: saved }, paramId)).toBe(expected);
    });

    it('leaves another device type’s band-shaped id alone', () => {
        const device = { type: 'grinder', parameterValues: { drive: 60 } };

        expect(valueWhenParameterIsAbsent(device, 'band0_drive')).toBeUndefined();
    });
});
