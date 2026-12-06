import { type ProjectContext } from '../../models/ProjectContext';

import { blankRanges } from './blankRanges';
import { findAgentReferenceNameSpans } from './findAgentReferenceNameSpans';
import { getProjectObjectNames } from './getProjectObjectNames';
import { STATED_NAME_FORMS } from './readStatedNaming';

/**
 * The text with the last occurrence of each written value blanked out: the value ("rename Kick to
 * Bass Drum") follows the target it is written to, and "rename Kick to Kick In" keeps the earlier
 * mention of the target.
 */
export function maskWrittenValues(text: string, values: readonly string[], context: ProjectContext): string {
    if (values.length === 0) {
        return text;
    }
    const objectNames = getProjectObjectNames(context);
    return values.reduce((masked, value) => {
        const last = findAgentReferenceNameSpans(masked, value, STATED_NAME_FORMS, objectNames).at(-1);
        return last === undefined ? masked : blankRanges(masked, [last], ' ');
    }, text);
}
