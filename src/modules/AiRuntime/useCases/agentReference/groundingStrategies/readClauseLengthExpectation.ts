import { type ActionClause } from './promptScope';

/** The one count the action's own clause states in bars ("2 bars"); a figure in any other unit is none. */
export function readClauseLengthExpectation(clause: ActionClause | undefined): number[] | null {
    if (clause === undefined) {
        return null;
    }
    const barCounts = clause.quantities.filter((quantity) => quantity.unit === 'bar');
    const [only] = barCounts;
    if (only === undefined) {
        return [];
    }
    return barCounts.length === 1 && only.value !== null ? [only.value] : null;
}
