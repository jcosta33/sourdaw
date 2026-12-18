import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { normalizePromptText } from './groundingStrategies/normalizePromptText';
import { refinementCourtesy } from './refinementCourtesy';

/** Whether the clause is strict courtesy alone ("please", "thanks") and names no project reference. */
export function isStrictCourtesyClause(maskedClause: string): boolean {
    return (
        !maskedClause.includes(PROJECT_REFERENCE_MASK_GLYPH) &&
        refinementCourtesy.strict.has(normalizePromptText(maskedClause))
    );
}
