import { type ProjectContext } from '../../../models/ProjectContext';

import { maskProjectReferences } from './maskProjectReferences';
import { maskQuotedLabels } from './maskQuotedLabels';

/** The prompt as the chord readers see the text around a chord: quotations and project names masked. */
export function maskChordPrompt(prompt: string, context: ProjectContext): string {
    return maskQuotedLabels(maskProjectReferences(prompt, context));
}
