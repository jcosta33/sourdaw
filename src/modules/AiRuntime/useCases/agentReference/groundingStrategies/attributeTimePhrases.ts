import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { getPromptClauses } from './getPromptClauses';
import { isCommandlessObjectClause } from './isCommandlessObjectClause';
import { isExplicitCommandClause } from './isExplicitCommandClause';
import { type RequestTimePhrase } from './requestTimePhrase';
import { resolveClauseActionIntent } from './resolveClauseActionIntent';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

type PromptClause = ReturnType<typeof getPromptClauses>[number];

/** The command clause a phrase belongs to, and its action when the clause resolves one. */
export type TimePhraseOwner = { clause: number; actionType: string | null };

/**
 * A time phrase, the clause it stands in (-1 for none), and the command clause it belongs to, or null when it
 * belongs to none.
 */
export type TimePhraseClaim = { phrase: RequestTimePhrase; clause: number; owner: TimePhraseOwner | null };

/** The command a clause opens: its action, or null when no single action resolves; undefined when it opens none. */
function readClauseCommand(clause: PromptClause, catalog: GroundingCatalog): string | null | undefined {
    if (!isExplicitCommandClause(clause.masked, catalog)) {
        return undefined;
    }
    return resolveClauseActionIntent(clause.masked, catalog)?.actionType ?? null;
}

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
    const commands = clauses.map((clause) => readClauseCommand(clause, catalog));
    const claims = phrases.map((phrase) => {
        const index = clauses.findIndex((clause) => phrase.start >= clause.start && phrase.start < clause.end);
        const clause = index < 0 ? null : findOwnerClause(index, clauses, commands, catalog);
        return {
            phrase,
            clause: index,
            owner: clause === null ? null : { clause, actionType: commands[clause] ?? null },
        };
    });
    return { claims, commandedActions: new Set(commands.flatMap((command) => command ?? [])), clauses };
}
