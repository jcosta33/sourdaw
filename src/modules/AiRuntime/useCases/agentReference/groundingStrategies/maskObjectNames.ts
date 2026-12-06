import { type ProjectContext } from '../../../models/ProjectContext';

import { MASKED_REFERENCE_PATTERN, maskProjectReferences, PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { maskStatedNames } from './maskStatedNames';
import { restoreStandaloneRetractionCues } from './restoreStandaloneRetractionCues';
import { withoutEnclosedNames } from './withoutEnclosedNames';

/**
 * Replaces synthetic `clip` prefixes inserted by `maskProjectReferences` when the original text did not
 * write the word `clip` there, so masking a clip name (such as `"Lead"`) never fabricates an intent
 * phrase like `"rename clip"` during cancellation attribution.
 */
function blankSyntheticClipPrefix(rawText: string, maskedText: string): string {
    return maskedText.replaceAll(MASKED_REFERENCE_PATTERN, (match, offset: number) => {
        if (match.startsWith('clip') && rawText.slice(offset, offset + 4).toLowerCase() !== 'clip') {
            return PROJECT_REFERENCE_MASK_GLYPH.repeat(match.length);
        }
        return match;
    });
}

/** The text with every project object's name and every stated new-object name blanked outside standalone trailing retraction cues. */
export function maskObjectNames(text: string, context: ProjectContext, statedNames: readonly string[]): string {
    const maskedProject = blankSyntheticClipPrefix(text, maskProjectReferences(text, context));
    return restoreStandaloneRetractionCues(text, withoutEnclosedNames(maskStatedNames(maskedProject, statedNames)));
}
