import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { getPromptClauses } from './getPromptClauses';
import { isCommandlessObjectClause } from './isCommandlessObjectClause';
import { readClauseCommand } from './readClauseCommand';
import { type RequestTimePhrase } from './requestTimePhrase';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

type PromptClause = ReturnType<typeof getPromptClauses>[number];

/** The command clause a phrase belongs to, and its action when the clause resolves one. */
export type TimePhraseOwner = { clause: number; actionType: string | null };

/**
 * A time phrase, the clause it stands in (-1 for none), and the command clause it belongs to, or null when it
 * belongs to none.
 */
export type TimePhraseClaim = { phrase: RequestTimePhrase; clause: number; owner: TimePhraseOwner | null };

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

/**
 * What each clause of a request commands (undefined when it opens no command, null when it opens one that
 * resolves no action) and the command clause each belongs to, the one reading the whole-request guard attributes
 * its phrases by and a timeline edit reads its range from.
 */
export type ClauseOwners = {
    commands: readonly (string | null | undefined)[];
    owners: readonly (number | null)[];
};

export function readClauseOwners(clauses: readonly PromptClause[], catalog: GroundingCatalog): ClauseOwners {
    const commands = clauses.map((clause) => readClauseCommand(clause, catalog));
    return { commands, owners: clauses.map((_, index) => findOwnerClause(index, clauses, commands, catalog)) };
}

/**
 * Each time phrase of the request with the command clause it belongs to, the actions its clauses command, and the
 * clauses the request splits into, which each owner's clause index names.
 */
export function attributeTimePhrases(
    prompt: string,
    masked: string,
    phrases: readonly RequestTimePhrase[],
    catalog: GroundingCatalog
): { claims: TimePhraseClaim[]; commandedActions: ReadonlySet<string>; clauses: readonly PromptClause[] } {
    const clauses = getPromptClauses(prompt, masked);
    const { commands, owners } = readClauseOwners(clauses, catalog);
    const claims = phrases.map((phrase) => {
        const index = clauses.findIndex((clause) => phrase.start >= clause.start && phrase.start < clause.end);
        const clause = owners[index] ?? null;
        return {
            phrase,
            clause: index,
            owner: clause === null ? null : { clause, actionType: commands[clause] ?? null },
        };
    });
    return { claims, commandedActions: new Set(commands.flatMap((command) => command ?? [])), clauses };
}
