import { getValueMismatchReason } from './getValueMismatchReason';
import { type ActionClause } from './promptScope';

/**
 * A quality is the user's only when the action's own clause names exactly one and the call supplies it;
 * "minor 7" names a minor seventh and never also minor. Two qualities there leave the chord undecided.
 */
export function validateChordQualityValue(
    valueRule: { argument: string },
    assertedValue: unknown,
    clause: ActionClause | undefined
): string | null {
    const named = new Set(clause?.qualities.map((quality) => quality.quality));
    if (named.size !== 1 || typeof assertedValue !== 'string' || !named.has(assertedValue)) {
        return getValueMismatchReason(valueRule.argument);
    }
    return null;
}
