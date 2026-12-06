import { normalizePromptText } from './groundingStrategies/normalizePromptText';
import { refinementCourtesy } from './refinementCourtesy';

/** Keeps track-level continuation open across a standalone strict courtesy clause ("please", "thanks"). */
export function retainsCourtesyLevelContinuation(
    continuesScope: boolean,
    maskedClause: string,
    decibelLevelForms: readonly unknown[]
): boolean {
    return (
        continuesScope &&
        decibelLevelForms.length > 0 &&
        !/□/u.test(maskedClause) &&
        refinementCourtesy.strict.has(normalizePromptText(maskedClause))
    );
}
