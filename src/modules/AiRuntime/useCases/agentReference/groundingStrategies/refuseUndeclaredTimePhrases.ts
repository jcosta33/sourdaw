import { type ActionClause } from './promptScope';
import { readClauseTimePhrases, type ClauseTimePhrase } from './readClauseTimePhrases';

const TIME_PHRASE_LABELS: Readonly<Record<ClauseTimePhrase, string>> = {
    'beat-position': 'a beat position',
    'bar-position': 'a bar position',
    'beat-range': 'a range of beats',
    'bar-range': 'a range of bars',
    'beat-count': 'a count of beats',
    'bar-count': 'a count of bars',
    section: 'a section or marker',
};

/**
 * The refusal of a clause stating a kind of time phrase the action does not declare, or null when every phrase
 * it states is one the action can honour. An action that cannot place its effect in time must not quietly
 * widen "in bars 1 to 8" or "for the chorus" to the whole project.
 */
export function refuseUndeclaredTimePhrases(
    declared: readonly ClauseTimePhrase[],
    clause: ActionClause,
    placeNames: readonly string[]
): string | null {
    const undeclared = readClauseTimePhrases(clause, placeNames).find((phrase) => !declared.includes(phrase));
    if (undeclared === undefined) {
        return null;
    }
    return `The request states ${TIME_PHRASE_LABELS[undeclared]} this command cannot honour`;
}
