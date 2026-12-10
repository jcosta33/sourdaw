import { getValueMismatchReason } from './getValueMismatchReason';
import { type ActionClause } from './promptScope';

/**
 * A root is the user's only when the action's own clause names exactly one and the call supplies it. A
 * second root there, negated ("not the D minor") or naming another object ("over the G bass"), leaves
 * the chord's root undecided, so the call is refused.
 */
export function validatePitchClassValue(
    valueRule: { argument: string },
    assertedValue: unknown,
    clause: ActionClause | undefined
): string | null {
    const named = new Set(clause?.roots.map((root) => root.pitchClass));
    if (named.size !== 1 || typeof assertedValue !== 'number' || !named.has(assertedValue)) {
        return getValueMismatchReason(valueRule.argument);
    }
    return null;
}
