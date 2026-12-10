import { escapeRegExp } from './escapeRegExp';
import { getValueMismatchReason } from './getValueMismatchReason';

type PitchClassRule = { argument: string; names: readonly (readonly string[])[] };

const LETTER_OR_ACCIDENTAL = String.raw`\p{L}\p{N}#♯♭`;
const NOTE_SPELLING_MAX_LENGTH = 2;
const ARTICLE_LETTER = 'A';

/** The pitch classes the request names, in no order; a bare "A" opening the request is the article. */
function readNamedPitchClasses(scopeText: string, names: PitchClassRule['names']): ReadonlySet<number> {
    const mentioned = new Set<number>();
    for (const [pitchClass, spellings] of names.entries()) {
        for (const spelling of spellings) {
            const flags = spelling.length <= NOTE_SPELLING_MAX_LENGTH ? 'gu' : 'giu';
            const pattern = new RegExp(
                `(?<![${LETTER_OR_ACCIDENTAL}])${escapeRegExp(spelling)}(?![${LETTER_OR_ACCIDENTAL}])`,
                flags
            );
            for (const match of scopeText.matchAll(pattern)) {
                const opensRequest = spelling === ARTICLE_LETTER && scopeText.slice(0, match.index).trim() === '';
                if (!opensRequest) {
                    mentioned.add(pitchClass);
                }
            }
        }
    }
    return mentioned;
}

/** A root the request did not name, or names differently, is not the user's: the call is refused. */
export function validatePitchClassValue(
    valueRule: PitchClassRule,
    assertedValue: unknown,
    scopeText: string
): string | null {
    const mentioned = readNamedPitchClasses(scopeText, valueRule.names);
    if (typeof assertedValue !== 'number' || !mentioned.has(assertedValue)) {
        return getValueMismatchReason(valueRule.argument);
    }
    return null;
}
