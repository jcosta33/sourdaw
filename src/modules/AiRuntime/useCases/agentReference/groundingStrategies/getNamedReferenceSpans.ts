import { CLOSENESS_RANK } from '../getBestAgentReferenceNameRanges';

import { type PromptReferenceSpan } from './bindDecibelFiguresToReferences';
import { getReferenceSpans } from './getReferenceRanges';

/**
 * Every named project object the scope text names, one span per stretch of text. The reading covering the longest
 * range takes it, so symbols a name's reading never matches ("Chorus ***") cannot rank a shorter name above a longer
 * one ("Chorus 2"); of readings covering the same range the closest takes it, as admission ranks them, so "Kick" in
 * "mute Kick" states Kick rather than 01 Kick, which the finder also reads there by the words after its index.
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
    const spans: PromptReferenceSpan[] = [];
    for (const { start, end, id } of readings) {
        if (!spans.some((span) => start < span.end && end > span.start)) {
            spans.push({ start, end, id });
        }
    }
    return spans;
}
