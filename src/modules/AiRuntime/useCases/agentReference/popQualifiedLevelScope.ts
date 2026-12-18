import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { type ActionPromptScope, type PromptClause } from './groundingStrategies/promptScope';
import { statesLevelQualifier } from './groundingStrategies/statesLevelQualifier';
import { statesLevelRange } from './groundingStrategies/statesLevelRange';
import { withdrawScopesBeforeUnreadClause } from './groundingStrategies/withdrawScopesBeforeUnreadClause';

/**
 * Pops the last level scope off the caller's `scopes` list when the clause cut off right after it
 * qualifies it ("in the chorus", "only for now"). That scope is the whole of what the request grounds
 * only when nothing says where, when or whether the level applies, so a qualifier the splitter cut off
 * leaves the level unread and the request asks. A clause that limits the level to part of the song
 * ("in the chorus", "over 4 bars") is also recorded in `ranges`, so the refusal can name it.
 */
export function popQualifiedLevelScope(
    scopes: ActionPromptScope[],
    input: {
        actionName: string;
        catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>;
        clause: PromptClause;
        context: ProjectContext;
        continuesScope: boolean;
        ranges: string[];
    }
): void {
    const { actionName, catalog, clause, context } = input;
    const entry = catalog.find((candidate) => candidate.actionType === actionName);
    const isLevelScope = input.continuesScope && scopes.length > 0 && actionName === 'setTrackGain';
    if (!isLevelScope || entry === undefined || !statesLevelQualifier({ clause, context, entry })) {
        return;
    }
    const qualified = scopes.pop();
    if (qualified !== undefined) {
        // The qualified level is left unread, so a read head beside it no longer stands alone.
        withdrawScopesBeforeUnreadClause(scopes, {
            actionName,
            clause: qualified,
            continuesScope: true,
            otherActionName: undefined,
            tracks: context.tracks,
            vcaGroups: context.vcaGroups,
        });
    }
    if (statesLevelRange({ clause, context, entry })) {
        input.ranges.push(clause.text.trim());
    }
}
