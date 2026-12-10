import { getPoliteCommandPrefixLength } from './getPoliteCommandPrefixLength';
import { readSectionRange } from './readSectionRange';

/**
 * What follows the beat range a command opens on, or null when the command does not open on one.
 * The command is read after its polite carrier, as the start gate reads it. The range is the one the
 * whole command states, read the way a section request reads it, and the text after it starts at the
 * next word: "from beat 16 to beat 32 remove the section Chorus" leaves "remove the section Chorus",
 * while a second range, a tail on the range, punctuation or a quote after it leaves null.
 */
export function stripSectionRangeLeadIn(clauseText: string): string | null {
    const commandSource = clauseText.slice(getPoliteCommandPrefixLength(clauseText)).trim();
    const range = readSectionRange(commandSource);
    if (range?.startIndex !== 0) {
        return null;
    }
    const rest = commandSource.slice(range.endIndex);
    if (!/^\s+\p{L}/u.test(rest)) {
        return null;
    }
    return rest.trim();
}
