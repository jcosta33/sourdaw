import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { getNegatedClauseActionTypes } from './getNegatedClauseActionTypes';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

/** Whether a masked clause states a negated command verb with no positive action intent of its own. */
export function isNegatedActionClause(clauseMasked: string, catalog: GroundingCatalog): boolean {
    return getNegatedClauseActionTypes(clauseMasked, catalog).length > 0;
}
