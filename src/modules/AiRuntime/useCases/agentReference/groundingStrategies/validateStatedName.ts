import { getValueMismatchReason } from './getValueMismatchReason';
import { normalizePromptText } from './normalizePromptText';

/** A name is the user's only when the request states one and the call supplies it as written, case and spacing aside. */
export function validateStatedName(argument: string, assertedValue: unknown, statedName: string | null): string | null {
    if (
        statedName === null ||
        typeof assertedValue !== 'string' ||
        normalizePromptText(assertedValue) !== normalizePromptText(statedName)
    ) {
        return getValueMismatchReason(argument);
    }
    return null;
}
