import { readSectionRange } from './readSectionRange';

/**
 * What follows the beat range a command opens on, or null when the command does not open on one.
 * The range is the one the whole command states, read the way a section request reads it, and the
 * text after it starts at the next word: "from beat 16 to beat 32 remove the section Chorus" leaves
 * "remove the section Chorus", while a second range, a tail on the range or a quoted opening leaves null.
 */
export function stripSectionRangeLeadIn(commandSource: string): string | null {
    const range = readSectionRange(commandSource);
    if (range?.startIndex !== 0) {
        return null;
    }
    const rest = commandSource.slice(range.endIndex);
    if (!/^\s/u.test(rest) || /^\s*["'“”‘’]/u.test(rest)) {
        return null;
    }
    return rest.trim();
}
