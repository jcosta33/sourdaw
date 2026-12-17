import { getValueMismatchReason } from './getValueMismatchReason';
import { type ActionPromptScope } from './promptScope';
import { type ChordClauseReading } from './readChordClause';

type ChordValueRule = { argument: string; kind: 'pitch-class' | 'chord-quality' | 'chord-beat' | 'chord-length' };

const BEAT_EPSILON = 1e-9;

function holdsValue(rule: ChordValueRule, assertedValue: unknown, reading: ChordClauseReading): boolean {
    switch (rule.kind) {
        case 'pitch-class':
            return !reading.namesBassNote && reading.roots.length === 1 && reading.roots[0] === assertedValue;
        case 'chord-quality':
            return reading.qualities.length === 1 && reading.qualities[0] === assertedValue;
        case 'chord-beat':
            return (
                reading.beat !== null &&
                typeof assertedValue === 'number' &&
                Math.abs(reading.beat - assertedValue) <= BEAT_EPSILON
            );
        case 'chord-length': {
            if (!reading.length.stated) {
                return assertedValue === undefined;
            }
            return (
                reading.length.beats !== null &&
                typeof assertedValue === 'number' &&
                Math.abs(reading.length.beats - assertedValue) <= BEAT_EPSILON
            );
        }
        default: {
            const _unhandledKind: never = rule.kind;
            return false;
        }
    }
}

/**
 * A chord part holds only when the chord's own clause states exactly that value. A scope that read no
 * chord clause, or a request whose chord clauses are not the call's, holds none: nothing is defaulted.
 */
export function validateChordValue(
    rule: ChordValueRule,
    assertedValue: unknown,
    actionScope: ActionPromptScope
): string | null {
    const reading = actionScope.chordReading;
    if (reading !== undefined && !reading.readsWhole && reading.refusal !== null) {
        return reading.refusal;
    }
    if (reading === undefined || !reading.readsWhole || !holdsValue(rule, assertedValue, reading)) {
        return getValueMismatchReason(rule.argument);
    }
    return null;
}
