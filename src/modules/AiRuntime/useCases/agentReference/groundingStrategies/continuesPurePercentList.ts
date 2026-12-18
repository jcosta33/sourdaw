import { type ProjectContext } from '../../../models/ProjectContext';

import { isFigureFirstPercentMember } from './isFigureFirstPercentMember';
import { PERCENT_FIGURE_SOURCE } from './percentFigureSource';
import { type ActionPromptScope, type PromptClause } from './promptScope';

// Not global: a global pattern keeps its position between tests.
const PERCENT_FIGURE = new RegExp(PERCENT_FIGURE_SOURCE, 'u');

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
        previousScope !== undefined &&
        PERCENT_FIGURE.test(previousScope.masked) &&
        isFigureFirstPercentMember(clause, context)
    );
}
