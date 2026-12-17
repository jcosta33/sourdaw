import { type ClauseOwners } from './attributeTimePhrases';

/**
 * The first of the clauses the whole-request time-phrase guard gives the command clause at `index`
 * (`readClauseOwners`): the clauses before every command when it is the first command, otherwise its own. The
 * clause itself when the guard gives it none.
 */
export function findFirstOwnedClause(index: number, { owners }: ClauseOwners): number {
    const first = owners.indexOf(index);
    return first < 0 ? index : first;
}
