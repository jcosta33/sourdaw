import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { isExplicitCommandClause } from './isExplicitCommandClause';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';

/**
 * Whether a masked clause names a project object with no command of its own ("insert time at bar 9, the Drum
 * Beat clip 2 bars"). What it states is about that object, so it never runs on as the clause before it.
 */
export function isCommandlessObjectClause(
    maskedClause: string,
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>
): boolean {
    return maskedClause.includes(PROJECT_REFERENCE_MASK_GLYPH) && !isExplicitCommandClause(maskedClause, catalog);
}
