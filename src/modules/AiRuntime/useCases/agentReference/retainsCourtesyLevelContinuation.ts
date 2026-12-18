import { isStrictCourtesyClause } from './isStrictCourtesyClause';

/** Keeps track-level continuation open across a standalone strict courtesy clause ("please", "thanks"). */
export function retainsCourtesyLevelContinuation(
    continuesScope: boolean,
    maskedClause: string,
    decibelLevelForms: readonly unknown[]
): boolean {
    return continuesScope && decibelLevelForms.length > 0 && isStrictCourtesyClause(maskedClause);
}
