import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { findFirstOwnedClause } from './findFirstOwnedClause';
import { getPromptClauses } from './getPromptClauses';
import { readRequestTimePhrases } from './readRequestTimePhrases';
import { withoutCarriedTimelineEditFigures } from './withoutCarriedTimelineEditFigures';

/**
 * The request text a timeline edit's range is read from: its own command clause, split as the whole-request
 * time-phrase guard splits the request, read from the text the guard reads its phrases from (every object name and
 * quoted label blanked, every section and marker left to read as a place), with the figures the edit's own values
 * carry set aside (`withoutCarriedTimelineEditFigures`). A name holding a time ("the Break at bar 9 clip") therefore
 * states no range. The clauses before every command, which the guard gives to the first, are read with it ("At bar
 * 9, add a time signature change"). A later clause is never read: one stating no time ("and import the MP3 file",
 * ", thanks") is no part of the range, and one stating a time the guard gives this command is the guard's to refuse.
 */
export function readTimelineEditStatement(
    scopeStart: number,
    prompt: string,
    context: ProjectContext,
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>
): string {
    const { masked, objectMasked } = readRequestTimePhrases(prompt, context);
    const clauses = getPromptClauses(prompt, masked);
    const ownIndex = clauses.findLastIndex((clause) => clause.start <= scopeStart);
    const own = clauses[ownIndex];
    if (own === undefined) {
        return withoutCarriedTimelineEditFigures(objectMasked.slice(scopeStart));
    }
    const firstIndex = findFirstOwnedClause(ownIndex, clauses, catalog);
    const start = firstIndex === ownIndex ? scopeStart : (clauses[firstIndex]?.start ?? scopeStart);
    return withoutCarriedTimelineEditFigures(objectMasked.slice(start, own.end));
}
