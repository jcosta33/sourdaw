import { findAgentReferenceNameSpans } from '../findAgentReferenceNameSpans';

export type ReferenceRange = {
    end: number;
    start: number;
};

/**
 * Every range of the command that states the reference, read by the shared name finder admission reads
 * names with, so no path takes a name to be something admission does not.
 */
export function getReferenceRanges(commandSource: string, reference: string): ReferenceRange[] {
    const ranges: ReferenceRange[] = [];
    for (const { start, end } of findAgentReferenceNameSpans(commandSource, reference, 'exact', [])) {
        if (!ranges.some((range) => range.start === start && range.end === end)) {
            ranges.push({ start, end });
        }
    }
    return ranges;
}
