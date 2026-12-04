import { type ProjectContext } from '../../../models/ProjectContext';

import { maskProjectReferences } from './maskProjectReferences';
import { maskStatedNames } from './maskStatedNames';

/** The text with every project object's name and every name the batch gives a new object blanked. */
export function maskObjectNames(text: string, context: ProjectContext, statedNames: readonly string[]): string {
    return maskStatedNames(maskProjectReferences(text, context), statedNames);
}
