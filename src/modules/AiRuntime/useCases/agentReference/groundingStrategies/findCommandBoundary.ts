import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { CLAUSE_COORDINATOR } from './chordResidue';
import { isExplicitCommandClause } from './isExplicitCommandClause';
import { isNegatedUnplannedCommand } from './isNegatedUnplannedCommand';
import { isReferencedPercentLevelClause } from './isReferencedPercentLevelClause';

const NEXT_CLAUSE_COORDINATOR = new RegExp(CLAUSE_COORDINATOR.source, 'iu');

/**
 * Where a chord part of a prompt ends when a coordinator hands over to another action's own command
 * ("and mute track B"): the start of that coordinator, or `end` when none does.
 */
export function findCommandBoundary(
    projectMasked: string,
    start: number,
    end: number,
    plannedActionNames: readonly string[] = []
): number {
    const catalog = getExecutableAppActionGroundingCatalog();
    const body = projectMasked.slice(start, end);
    const boundary = Array.from(body.matchAll(CLAUSE_COORDINATOR)).find((separator) => {
        const slice = body.slice(separator.index + separator[0].length);
        const nextCoordinator = NEXT_CLAUSE_COORDINATOR.exec(slice);
        const segment = nextCoordinator === null ? slice : slice.slice(0, nextCoordinator.index);
        return (
            isExplicitCommandClause(slice, catalog) ||
            (plannedActionNames.includes('setTrackGain') && isReferencedPercentLevelClause(segment)) ||
            isNegatedUnplannedCommand(segment, plannedActionNames)
        );
    });
    return boundary === undefined ? end : start + boundary.index;
}
