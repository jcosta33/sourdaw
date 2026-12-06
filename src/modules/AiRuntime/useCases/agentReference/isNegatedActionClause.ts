import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { isNegatedIntent } from './groundingStrategies/isNegatedIntent';
import { resolveClauseActionIntent } from './groundingStrategies/resolveClauseActionIntent';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

/** Whether a masked clause states a negated command verb with no positive action intent of its own. */
export function isNegatedActionClause(clauseMasked: string, catalog: GroundingCatalog): boolean {
    return (
        resolveClauseActionIntent(clauseMasked, catalog) === null &&
        catalog.some((entry) => entry.intentPhrases.some((phrase) => isNegatedIntent(clauseMasked, phrase)))
    );
}
