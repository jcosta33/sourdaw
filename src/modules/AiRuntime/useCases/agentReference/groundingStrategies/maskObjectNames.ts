import { type ProjectContext } from '../../../models/ProjectContext';

import { maskProjectReferences } from './maskProjectReferences';
import { maskStatedNames } from './maskStatedNames';
import { restoreStandaloneRetractionCues } from './restoreStandaloneRetractionCues';

/** The text with every project object's name and every stated new-object name blanked outside standalone trailing retraction cues. */
export function maskObjectNames(text: string, context: ProjectContext, statedNames: readonly string[]): string {
    return restoreStandaloneRetractionCues(text, maskStatedNames(maskProjectReferences(text, context), statedNames));
}
