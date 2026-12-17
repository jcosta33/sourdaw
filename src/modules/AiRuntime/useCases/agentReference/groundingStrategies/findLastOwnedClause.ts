import { type ClauseOwners } from './attributeTimePhrases';

/**
 * The last of the clauses the whole-request time-phrase guard gives the command clause at `index`
 * (`readClauseOwners`): its own, or the last commandless clause after it that runs on from it ("add a time
 * signature change to 3/4, at bar 9"). The clause itself when the guard gives it none.
 */
export function findLastOwnedClause(index: number, { owners }: ClauseOwners): number {
    const last = owners.lastIndexOf(index);
    return last < 0 ? index : last;
}
