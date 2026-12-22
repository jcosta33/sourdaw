import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { CLAUSE_COORDINATOR } from './chordResidue';
import { isExplicitCommandClause } from './isExplicitCommandClause';

/**
 * Where a chord part of a prompt ends when a coordinator hands over to another action's own command
 * ("and mute track B"): the start of that coordinator, or `end` when none does.
 */
export function findCommandBoundary(projectMasked: string, start: number, end: number): number {
    const catalog = getExecutableAppActionGroundingCatalog();
    const body = projectMasked.slice(start, end);
    const boundary = Array.from(body.matchAll(CLAUSE_COORDINATOR)).find((separator) =>
        isExplicitCommandClause(body.slice(separator.index + separator[0].length), catalog)
    );
    return boundary === undefined ? end : start + boundary.index;
}
