import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';
import { blankRanges } from '../blankRanges';

import { readClauseOwners } from './attributeTimePhrases';
import { findFirstOwnedClause } from './findFirstOwnedClause';
import { findLastOwnedClause } from './findLastOwnedClause';
import { getPromptClauses } from './getPromptClauses';
import { readRequestTimePhrases } from './readRequestTimePhrases';
import { withoutCarriedTimelineEditFigures } from './withoutCarriedTimelineEditFigures';

/**
 * The request text a timeline edit's range is read from: exactly the clauses the whole-request time-phrase guard
 * gives the command (`readClauseOwners`, the one reading both use), split as the guard splits the request, read
 * from the text the guard reads its phrases from (every object name and quoted label blanked, every section and
 * marker left to read as a place), with the figures the edit's own values carry set aside
 * (`withoutCarriedTimelineEditFigures`). A name holding a time ("the Break at bar 9 clip") therefore states no
 * range. Those clauses are the commandless ones before every command, which the guard gives to the first ("At bar
 * 9, add a time signature change"), the command's own, and the commandless ones after it that run on from it
 * ("add a time signature change to 3/4, at bar 9"); a clause between them that the command does not own, one
 * naming an object with no command of its own or another command's, is blanked. A clause stating no time ("and
 * import the MP3 file", ", thanks") adds nothing to the range, and a second range in an owned clause is the guard's
 * to refuse.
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
    const clauseOwners = readClauseOwners(clauses, catalog);
    const firstIndex = findFirstOwnedClause(ownIndex, clauseOwners);
    const lastIndex = findLastOwnedClause(ownIndex, clauseOwners);
    const start = firstIndex === ownIndex ? scopeStart : (clauses[firstIndex]?.start ?? scopeStart);
    const notOwned = clauses.filter(
        (_, index) => index >= firstIndex && index <= lastIndex && clauseOwners.owners[index] !== ownIndex
    );
    return withoutCarriedTimelineEditFigures(
        blankRanges(objectMasked, notOwned, ' ').slice(start, clauses[lastIndex]?.end ?? own.end)
    );
}
