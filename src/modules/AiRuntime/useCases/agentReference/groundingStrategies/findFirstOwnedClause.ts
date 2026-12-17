import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type getPromptClauses } from './getPromptClauses';
import { readClauseCommand } from './readClauseCommand';

/**
 * The first of the clauses whose time phrases the whole-request time-phrase guard gives the command clause at
 * `index`: the request's first clause when no clause before it opens a command, since a clause before every command
 * belongs to the first ("At bar 9, add a time signature change"), and otherwise its own.
 */
export function findFirstOwnedClause(
    index: number,
    clauses: readonly ReturnType<typeof getPromptClauses>[number][],
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>
): number {
    const leading = clauses.slice(0, index);
    return leading.some((clause) => readClauseCommand(clause, catalog) !== undefined) ? index : 0;
}
