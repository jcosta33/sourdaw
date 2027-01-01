import { GRID_EPSILON, getTimeSignatureSegmentAtBeat } from '../../models/TimeSignatureMap';

import { type MeterInput } from './meterInput';

/**
 * Returns the constant meter across `[fromBeat, toBeat)` or `null` when the
 * span is empty/invalid or crossed by a meter change.
 */
export function getConstantMeterInRange({
    changes,
    fromBeat,
    toBeat,
    defaultNumerator,
    defaultDenominator,
}: MeterInput & { fromBeat: number; toBeat: number }): { numerator: number; denominator: number } | null {
    if (!Number.isFinite(fromBeat) || !Number.isFinite(toBeat) || fromBeat >= toBeat) {
        return null;
    }

    let cursor = fromBeat;
    let first = getTimeSignatureSegmentAtBeat(changes, cursor, defaultNumerator, defaultDenominator);
    // Advance past a segment that only lasts a float hair before a boundary change.
    if (first.endBeat <= fromBeat + GRID_EPSILON && first.endBeat < toBeat && Number.isFinite(first.endBeat)) {
        cursor = first.endBeat;
        first = getTimeSignatureSegmentAtBeat(changes, cursor, defaultNumerator, defaultDenominator);
    }

    if (
        !Number.isFinite(first.numerator) ||
        first.numerator <= 0 ||
        !Number.isFinite(first.denominator) ||
        first.denominator <= 0
    ) {
        return null;
    }

    while (cursor < toBeat - GRID_EPSILON) {
        const segment = getTimeSignatureSegmentAtBeat(changes, cursor, defaultNumerator, defaultDenominator);
        if (segment.numerator !== first.numerator || segment.denominator !== first.denominator) {
            return null;
        }
        if (!Number.isFinite(segment.endBeat)) {
            break;
        }
        if (segment.endBeat <= cursor) {
            return null;
        }
        cursor = segment.endBeat;
    }

    return { numerator: first.numerator, denominator: first.denominator };
}
