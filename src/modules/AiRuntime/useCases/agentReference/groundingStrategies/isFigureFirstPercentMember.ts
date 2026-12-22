import { type ProjectContext } from '../../../models/ProjectContext';

import { type PromptClause } from './promptScope';
import { readPercentListMember } from './readPercentListMember';

/** Whether the clause is a figure-first member "N% on|for [the] <Track> [track]" naming one whole track. */
export function isFigureFirstPercentMember(clause: PromptClause, context: ProjectContext): boolean {
    return readPercentListMember(clause, context)?.figureFirst === true;
}
