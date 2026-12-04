import { type ProjectContext } from '../../../models/ProjectContext';

import { isLeftAsWritten } from './isLeftAsWritten';
import { MASKED_REFERENCE_PATTERN } from './maskProjectReferences';
import { namesOnlyNonTrackObject } from './namesOnlyNonTrackObject';
import { type PromptClause } from './promptScope';

/**
 * Whether a continuation adds an object other than a track to a track action's level: "set Drums to
 * -6 dB, Vocal Take to -3 dB" names the clip Vocal Take, which no fader is, and so does the word "clip"
 * the masking leaves as written. `targetCapability` is the capability of the action's first target.
 */
export function continuesOntoNonTrackObject(
    targetCapability: string | undefined,
    clause: PromptClause,
    context: ProjectContext
): boolean {
    if (targetCapability !== 'track') {
        return false;
    }
    const [reference] = clause.masked.matchAll(MASKED_REFERENCE_PATTERN);
    if (reference === undefined) {
        return false;
    }
    const span = { start: reference.index, end: reference.index + reference[0].length };
    return (
        isLeftAsWritten(clause.text, clause.masked, span) ||
        namesOnlyNonTrackObject(clause.text.slice(span.start, span.end), context)
    );
}
