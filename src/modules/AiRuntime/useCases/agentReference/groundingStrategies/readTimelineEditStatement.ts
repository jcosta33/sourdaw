import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { findFirstOwnedClause } from './findFirstOwnedClause';
import { getPromptClauses } from './getPromptClauses';
import { maskObjectNames } from './maskObjectNames';
import { maskQuotedLabels } from './maskQuotedLabels';
import { withoutCarriedTimelineEditFigures } from './withoutCarriedTimelineEditFigures';

/**
 * The request text a timeline edit's range is read from: its own command clause, split as the whole-request
 * time-phrase guard splits the request (object names and quoted labels masked), with the figures the edit's own
 * values carry set aside (`withoutCarriedTimelineEditFigures`). The clauses before every command, which the guard
 * gives to the first, are read with it as the guard masks them ("At bar 9, add a time signature change"). A later
 * clause is never read: one stating no time ("and import the MP3 file", ", thanks") is no part of the range, and
 * one stating a time the guard gives this command is the guard's to refuse.
 */
export function readTimelineEditStatement(
    scopeStart: number,
    prompt: string,
    context: ProjectContext,
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>
): string {
    const masked = maskQuotedLabels(maskObjectNames(prompt, context, []));
    const clauses = getPromptClauses(prompt, masked);
    const ownIndex = clauses.findLastIndex((clause) => clause.start <= scopeStart);
    const own = clauses[ownIndex];
    if (own === undefined) {
        return withoutCarriedTimelineEditFigures(prompt.slice(scopeStart));
    }
    const firstIndex = findFirstOwnedClause(ownIndex, clauses, catalog);
    const leading = firstIndex === ownIndex ? '' : masked.slice(clauses[firstIndex]?.start, scopeStart);
    return withoutCarriedTimelineEditFigures(`${leading}${prompt.slice(scopeStart, own.end)}`);
}
