import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { getPromptClauses } from './getPromptClauses';
import { readClauseOwners } from './readClauseOwners';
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
