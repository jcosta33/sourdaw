import { type AgentReferenceNameSpan } from '../findAgentReferenceNameSpans';
import { CLOSENESS_RANK } from '../getBestAgentReferenceNameRanges';

import { type PromptReferenceSpan } from './bindDecibelFiguresToReferences';
import { getReferenceSpans } from './getReferenceSpans';

type NameReading = AgentReferenceNameSpan & { id: string };

function overlaps(left: NameReading, right: NameReading): boolean {
    return left.start < right.end && left.end > right.start;
}

function contains(outer: NameReading, inner: NameReading): boolean {
    return outer.start <= inner.start && inner.end <= outer.end;
}

/** Whether left ranks at least as high as right in the longest-then-closest order. */
function ranksAtLeastAsHigh(left: NameReading, right: NameReading): boolean {
    const leftLength = left.end - left.start;
    const rightLength = right.end - right.start;
    return (
        leftLength > rightLength ||
        (leftLength === rightLength && CLOSENESS_RANK[left.closeness] <= CLOSENESS_RANK[right.closeness])
    );
}

/** Whether another object reads exactly the same range as closely, so the text there states neither alone. */
function isReadEquallyByAnother(reading: NameReading, readings: readonly NameReading[]): boolean {
    return readings.some(
        (other) =>
            other.id !== reading.id &&
            other.start === reading.start &&
            other.end === reading.end &&
            other.closeness === reading.closeness
    );
}

/**
 * Every named project object the scope text names, one span per stretch of text. Where two objects read a range
 * equally ("Kick" beside 01 Kick and 02 Kick), admission takes the text to state both, so the range is settled for
 * neither before any reading is chosen and still keeps a reading fully inside it, whose priority is no higher, from
 * taking it, even when a longer overlapping reading shadows the tie. The remaining reading covering the longest
 * range takes it, so symbols a name's reading never matches ("Chorus ***") cannot rank a shorter name above a longer
 * one ("Chorus 2"); of readings covering the same range the closest takes it, as admission ranks them, so "Kick" in
 * "mute Kick" states Kick rather than 01 Kick, which the finder also reads there by the words after its index.
 */
export function getNamedReferenceSpans(
    scopeText: string,
    objects: readonly { id: string; name: string }[]
): PromptReferenceSpan[] {
    const names = objects.map((object) => object.name);
    const readings = objects
        .flatMap((object) =>
            getReferenceSpans(scopeText, object.name, names).map((span) => ({ ...span, id: object.id }))
        )
        .toSorted(
            (left, right) =>
                right.end - right.start - (left.end - left.start) ||
                CLOSENESS_RANK[left.closeness] - CLOSENESS_RANK[right.closeness]
        );
    const tiedReadings = readings.filter((reading) => isReadEquallyByAnother(reading, readings));
    const candidates = readings.filter(
        (reading) =>
            !tiedReadings.includes(reading) &&
            !tiedReadings.some((tied) => contains(tied, reading) && ranksAtLeastAsHigh(tied, reading))
    );
    const bestReadings: NameReading[] = [];
    for (const reading of candidates) {
        if (!bestReadings.some((best) => overlaps(best, reading))) {
            bestReadings.push(reading);
        }
    }
    return bestReadings.map(({ start, end, id }) => ({ start, end, id }));
}
