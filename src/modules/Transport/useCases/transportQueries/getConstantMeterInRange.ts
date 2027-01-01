import { GRID_EPSILON, type TimeSignatureSegment, getTimeSignatureSegmentAtBeat } from '../../models/TimeSignatureMap';

import { type MeterInput } from './meterInput';

type MeterRangeQuery = MeterInput & { fromBeat: number; toBeat: number };

function isValidRange(fromBeat: number, toBeat: number): boolean {
    return Number.isFinite(fromBeat) && Number.isFinite(toBeat) && fromBeat < toBeat;
}

function isPositiveMeter(segment: Pick<TimeSignatureSegment, 'numerator' | 'denominator'>): boolean {
    return (
        Number.isFinite(segment.numerator) &&
        segment.numerator > 0 &&
        Number.isFinite(segment.denominator) &&
        segment.denominator > 0
    );
}

function resolveFirstSegment({
    changes,
    fromBeat,
    toBeat,
    defaultNumerator,
    defaultDenominator,
}: MeterRangeQuery): { cursor: number; first: TimeSignatureSegment } | null {
    let cursor = fromBeat;
    let first = getTimeSignatureSegmentAtBeat(changes, cursor, defaultNumerator, defaultDenominator);
    // Advance past a segment that only lasts a float hair before a boundary change.
    if (first.endBeat <= fromBeat + GRID_EPSILON && first.endBeat < toBeat && Number.isFinite(first.endBeat)) {
        cursor = first.endBeat;
        first = getTimeSignatureSegmentAtBeat(changes, cursor, defaultNumerator, defaultDenominator);
    }
    if (!isPositiveMeter(first)) {
        return null;
    }
    return { cursor, first };
}

function hasConstantMeterAcrossRange(
    { changes, toBeat, defaultNumerator, defaultDenominator }: Omit<MeterRangeQuery, 'fromBeat'>,
    initialCursor: number,
    first: TimeSignatureSegment
): boolean {
    let cursor = initialCursor;
    while (cursor < toBeat - GRID_EPSILON) {
        const segment = getTimeSignatureSegmentAtBeat(changes, cursor, defaultNumerator, defaultDenominator);
        if (segment.numerator !== first.numerator || segment.denominator !== first.denominator) {
            return false;
        }
        if (!Number.isFinite(segment.endBeat)) {
            return true;
        }
        if (segment.endBeat <= cursor) {
            return false;
        }
        cursor = segment.endBeat;
    }
    return true;
}

/**
 * Returns the constant meter across `[fromBeat, toBeat)` or `null` when the
 * span is empty/invalid or crossed by a meter change.
 */
export function getConstantMeterInRange(query: MeterRangeQuery): { numerator: number; denominator: number } | null {
    if (!isValidRange(query.fromBeat, query.toBeat)) {
        return null;
    }
    const resolved = resolveFirstSegment(query);
    if (!resolved) {
        return null;
    }
    if (!hasConstantMeterAcrossRange(query, resolved.cursor, resolved.first)) {
        return null;
    }
    return { numerator: resolved.first.numerator, denominator: resolved.first.denominator };
}
