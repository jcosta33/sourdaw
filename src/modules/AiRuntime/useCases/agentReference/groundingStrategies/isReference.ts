import { type ProjectContext } from '../../../models/ProjectContext';
import { LEVEL_CONTROL_WORDS } from '../protectionObjectForms';

import { CLOSING_PHRASES } from './closingPhrases';
import { isLeftAsWritten } from './isLeftAsWritten';
import { type LevelClause, type ReadSpan } from './levelClauseTypes';
import { namesOnlyNonTrackObject } from './namesOnlyNonTrackObject';
import { normalizePromptText } from './normalizePromptText';

/** The words a clip, device or parameter name may share with the level clause it stands in. */
const LEVEL_CLAUSE_OWN_WORDS: ReadonlySet<string> = new Set([
    ...LEVEL_CONTROL_WORDS,
    ...CLOSING_PHRASES.flatMap((phrase) => normalizePromptText(phrase).split(' ')),
]);

/**
 * Whether a masked span is a reference. The mask writes a four-character clip name as `clip` alone, so
 * a span the masking left as the text wrote it is the word "clip". A span whose text is one of a level
 * clause's own words and names only a clip, device or parameter ("the volume of the Drums" beside a
 * Volume parameter, "in the mix" beside a Mix parameter) is that word: the clause names no such object
 * by it, and a request aimed at the object ("the Drums mix") still reads the word outside the level's.
 */
export function isReference(clause: LevelClause, span: ReadSpan, context: ProjectContext): boolean {
    if (isLeftAsWritten(clause.text, clause.masked, span)) {
        return false;
    }
    const text = clause.text.slice(span.start, span.end);
    return !(LEVEL_CLAUSE_OWN_WORDS.has(normalizePromptText(text)) && namesOnlyNonTrackObject(text, context));
}
