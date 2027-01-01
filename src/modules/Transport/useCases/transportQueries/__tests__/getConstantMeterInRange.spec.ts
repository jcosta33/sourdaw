import { describe, expect, it } from 'vitest';

import { type TimeSignatureChange } from '../../../models/TimeSignatureMap';
import { getConstantMeterInRange } from '../getConstantMeterInRange';

function change(id: string, beat: number, numerator: number, denominator: number): TimeSignatureChange {
    return { id, beat, numerator, denominator };
}

describe('getConstantMeterInRange', () => {
    it('returns the default meter when there are no changes', () => {
        expect(
            getConstantMeterInRange({
                changes: [],
                fromBeat: 0,
                toBeat: 8,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toEqual({ numerator: 4, denominator: 4 });
    });

    it('returns a non-default constant 3/4 or compound 6/8 meter', () => {
        expect(
            getConstantMeterInRange({
                changes: [change('ts-1', 4, 3, 4)],
                fromBeat: 4,
                toBeat: 10,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toEqual({ numerator: 3, denominator: 4 });

        expect(
            getConstantMeterInRange({
                changes: [change('ts-1', 4, 6, 8)],
                fromBeat: 4,
                toBeat: 10,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toEqual({ numerator: 6, denominator: 8 });
    });

    it('returns null when a meter change occurs strictly inside the range', () => {
        expect(
            getConstantMeterInRange({
                changes: [change('ts-1', 4, 3, 4)],
                fromBeat: 0,
                toBeat: 8,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toBeNull();
    });

    it('adopts a change at fromBeat and ignores a change at toBeat', () => {
        const changes = [change('ts-1', 4, 3, 4), change('ts-2', 7, 5, 8)];

        expect(
            getConstantMeterInRange({
                changes,
                fromBeat: 4,
                toBeat: 7,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toEqual({ numerator: 3, denominator: 4 });

        expect(
            getConstantMeterInRange({
                changes: [change('ts-1', 4, 3, 4)],
                fromBeat: 0,
                toBeat: 4,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toEqual({ numerator: 4, denominator: 4 });
    });

    it('treats a float-hair start just before a boundary as entering the new meter', () => {
        expect(
            getConstantMeterInRange({
                changes: [change('ts-1', 4, 3, 4)],
                fromBeat: 4 - 1e-15,
                toBeat: 7,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toEqual({ numerator: 3, denominator: 4 });
    });

    it('treats a change a float hair before toBeat as belonging to the outgoing meter', () => {
        expect(
            getConstantMeterInRange({
                changes: [change('ts-1', 4 - 1e-15, 3, 4)],
                fromBeat: 0,
                toBeat: 4,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toEqual({ numerator: 4, denominator: 4 });
    });

    it('stays constant across a redundant same-meter change', () => {
        expect(
            getConstantMeterInRange({
                changes: [change('ts-1', 4, 4, 4)],
                fromBeat: 0,
                toBeat: 8,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toEqual({ numerator: 4, denominator: 4 });
    });

    it('uses last-wins semantics for duplicate changes on the same beat', () => {
        const changes = [change('ts-1', 4, 3, 4), change('ts-2', 4, 6, 8)];

        expect(
            getConstantMeterInRange({
                changes,
                fromBeat: 4,
                toBeat: 7,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toEqual({ numerator: 6, denominator: 8 });

        expect(
            getConstantMeterInRange({
                changes,
                fromBeat: 0,
                toBeat: 7,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toBeNull();
    });

    it.each([
        { fromBeat: 4, toBeat: 4, defaultNumerator: 4, defaultDenominator: 4 },
        { fromBeat: 8, toBeat: 4, defaultNumerator: 4, defaultDenominator: 4 },
        { fromBeat: Number.NaN, toBeat: 4, defaultNumerator: 4, defaultDenominator: 4 },
        { fromBeat: 0, toBeat: Number.POSITIVE_INFINITY, defaultNumerator: 4, defaultDenominator: 4 },
        { fromBeat: 0, toBeat: 4, defaultNumerator: 0, defaultDenominator: 4 },
        { fromBeat: 0, toBeat: 4, defaultNumerator: 4, defaultDenominator: 0 },
    ])(
        'returns null for invalid span or non-positive meter ($fromBeat..$toBeat, $defaultNumerator/$defaultDenominator)',
        ({ fromBeat, toBeat, defaultNumerator, defaultDenominator }) => {
            expect(
                getConstantMeterInRange({
                    changes: [],
                    fromBeat,
                    toBeat,
                    defaultNumerator,
                    defaultDenominator,
                })
            ).toBeNull();
        }
    );
});
