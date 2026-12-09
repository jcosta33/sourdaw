import { type AgentReferenceNameSpan } from '../findAgentReferenceNameSpans';
import { CLOSENESS_RANK } from '../getBestAgentReferenceNameRanges';

import { type PromptReferenceSpan } from './bindDecibelFiguresToReferences';
import { getReferenceSpans } from './getReferenceRanges';

type NameReading = AgentReferenceNameSpan & { id: string };

function overlaps(left: NameReading, right: NameReading): boolean {
    return left.start < right.end && left.end > right.start;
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
 * Every named project object the scope text names, one span per stretch of text. The reading covering the longest
 * range takes it, so symbols a name's reading never matches ("Chorus ***") cannot rank a shorter name above a longer
 * one ("Chorus 2"); of readings covering the same range the closest takes it, as admission ranks them, so "Kick" in
 * "mute Kick" states Kick rather than 01 Kick, which the finder also reads there by the words after its index. Where
 * two objects read the best reading's range equally ("Kick" beside 01 Kick and 02 Kick), admission takes the text to
 * state both, so the range is spanned for neither and still keeps shorter readings inside it from taking it.
 */
export function getNamedReferenceSpans(
    scopeText: string,
    objects: readonly { id: string; name: string }[]
): PromptReferenceSpan[] {
    const readings = objects
        .flatMap((object) => getReferenceSpans(scopeText, object.name).map((span) => ({ ...span, id: object.id })))
        .toSorted(
            (left, right) =>
                right.end - right.start - (left.end - left.start) ||
                CLOSENESS_RANK[left.closeness] - CLOSENESS_RANK[right.closeness]
        );
    const bestReadings: NameReading[] = [];
    for (const reading of readings) {
        if (!bestReadings.some((best) => overlaps(best, reading))) {
            bestReadings.push(reading);
        }
    }
    return bestReadings
        .filter((reading) => !isReadEquallyByAnother(reading, readings))
        .map(({ start, end, id }) => ({ start, end, id }));
}
