import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type getPromptClauses } from './getPromptClauses';
import { isCommandlessObjectClause } from './isCommandlessObjectClause';
import { readClauseCommand } from './readClauseCommand';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

type PromptClause = ReturnType<typeof getPromptClauses>[number];

/**
 * What each clause of a request commands (undefined when it opens no command, null when it opens one that
 * resolves no action) and the command clause each belongs to, the one reading the whole-request guard attributes
 * its phrases by and a timeline edit reads its range from.
 */
export type ClauseOwners = {
    commands: readonly (string | null | undefined)[];
    owners: readonly (number | null)[];
};

/**
 * The command clause a clause's phrases belong to: its own when it opens a command; otherwise the command before
 * it, which it runs on from, unless it names an object with no command of its own; and a clause before every
 * command, the command after it ("In the chorus, reverse the clip").
 */
function findOwnerClause(
    index: number,
    clauses: readonly PromptClause[],
    commands: readonly (string | null | undefined)[],
    catalog: GroundingCatalog
): number | null {
    if (commands[index] !== undefined) {
        return index;
    }
    const previous = commands.findLastIndex((command, at) => at < index && command !== undefined);
    if (previous >= 0) {
        return isCommandlessObjectClause(clauses[index]?.masked ?? '', catalog) ? null : previous;
    }
    const next = commands.findIndex((command, at) => at > index && command !== undefined);
    return next >= 0 ? next : null;
}

export function readClauseOwners(clauses: readonly PromptClause[], catalog: GroundingCatalog): ClauseOwners {
    const commands = clauses.map((clause) => readClauseCommand(clause, catalog));
    return { commands, owners: clauses.map((_, index) => findOwnerClause(index, clauses, commands, catalog)) };
}
