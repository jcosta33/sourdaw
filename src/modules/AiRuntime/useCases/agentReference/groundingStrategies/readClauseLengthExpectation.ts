import { isStatedLength } from './isStatedLength';
import { type ActionClause } from './promptScope';

/** The one count the clause states in bars ("2 bars"); a figure in any other unit is none. */
function readStatedBarCount(clause: ActionClause): number[] | null {
    const barCounts = clause.quantities.filter((quantity) => quantity.unit === 'bar');
    const [only] = barCounts;
    if (only === undefined) {
        return [];
    }
    return barCounts.length === 1 && only.value !== null ? [only.value] : null;
}

/**
 * The values a length rule expects from the action's own clause: a bar count reads its one count in bars,
 * and a chord length expects nothing only when the clause states no length, since whether a stated one
 * holds is the chord length rule's to decide.
 */
export function readClauseLengthExpectation(
    clause: ActionClause | undefined,
    unit: 'beat-length' | 'bar-count'
): number[] | null {
    if (clause === undefined) {
        return null;
    }
    if (unit === 'bar-count') {
        return readStatedBarCount(clause);
    }
    return clause.quantities.some(isStatedLength) ? null : [];
}
