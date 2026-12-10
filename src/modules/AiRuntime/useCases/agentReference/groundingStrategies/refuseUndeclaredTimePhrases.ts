import {
    readClauseTimePhrases,
    type ClauseObjectNames,
    type ClauseTimePhrase,
    type DeclarableTimePhrase,
} from './readClauseTimePhrases';

/** The time phrases an action can honour, and the argument they bind to when it has one. */
type TimeGuard = {
    declared: readonly DeclarableTimePhrase[];
    argument?: string;
};

const TIME_PHRASE_LABELS: Readonly<Record<ClauseTimePhrase, string>> = {
    'beat-position': 'a beat position',
    'bar-position': 'a bar position',
    'beat-range': 'a range of beats',
    'bar-range': 'a range of bars',
    'beat-count': 'a count of beats',
    'bar-count': 'a count of bars',
    section: 'a section or marker',
    'clock-time': 'a clock time',
    'unresolved-time': 'a time phrase in words',
};

function describeRefusal({ declared, argument }: TimeGuard, undeclared: ClauseTimePhrase): string {
    const refusal = `The request states ${TIME_PHRASE_LABELS[undeclared]} this command cannot honour`;
    if (argument === undefined || declared.length === 0) {
        return refusal;
    }
    const honoured = declared.map((phrase) => TIME_PHRASE_LABELS[phrase]).join(' or ');
    return `${refusal}; ${argument} takes only ${honoured}`;
}

/**
 * The refusal of a clause stating a kind of time phrase the action does not declare, or null when every phrase
 * it states is one the action can honour. An action that cannot place its effect in time must not quietly
 * widen "in bars 1 to 8" or "for the chorus" to the whole project.
 */
export function refuseUndeclaredTimePhrases(guard: TimeGuard, text: string, names: ClauseObjectNames): string | null {
    const undeclared = readClauseTimePhrases(text, names).find(
        (phrase) => !guard.declared.some((declared) => declared === phrase)
    );
    if (undeclared === undefined) {
        return null;
    }
    return describeRefusal(guard, undeclared);
}
