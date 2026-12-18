import { type ProjectContext } from '../../../models/ProjectContext';

import { isFigureFirstPercentMember } from './isFigureFirstPercentMember';
import { type ActionPromptScope, type PromptClause } from './promptScope';

/**
 * Whether a figure-first member ("60% on Drums") continues the percent level the scope before it states onto its
 * own track. The caller has read the whole request as a pure percent list.
 */
export function continuesPurePercentList(
    clause: PromptClause,
    previousScope: ActionPromptScope | undefined,
    context: ProjectContext
): boolean {
    return (
        previousScope !== undefined && /\d%/u.test(previousScope.masked) && isFigureFirstPercentMember(clause, context)
    );
}
