import { type LevelClause, type ReadSpan } from './levelClauseTypes';
import { MASKED_REFERENCE_PATTERN } from './maskProjectReferences';

/** The spans of `clause.masked[from, to)` the masking hid, in order. */
export function findMaskedSpans(clause: LevelClause, from: number, to: number): ReadSpan[] {
    return Array.from(clause.masked.slice(0, to).matchAll(MASKED_REFERENCE_PATTERN), (span) => ({
        start: span.index,
        end: span.index + span[0].length,
    })).filter((span) => span.end > from);
}
