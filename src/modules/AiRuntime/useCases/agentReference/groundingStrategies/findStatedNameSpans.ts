import { escapeRegExp } from './escapeRegExp';

/** A quotation mark around a name the refinement states. */
export const NAME_QUOTE_OPENERS = '"“‘\'«`';
export const NAME_QUOTE_CLOSERS = '"”’\'»`';

/**
 * A name written without quotes whose marks all sit inside it ("Kick-In", "Kick/Snare", "Kick & Snare"):
 * words joined by a hyphen, slash, period or apostrophe that touch letters on both sides, a spaced
 * ampersand or spaces. Any other mark, a spaced dash above all, may end the name and state something else.
 */
export const PLAIN_NAME = /^[\p{L}\p{N}]+(?:(?:[-/.'’]|\s+&\s+|\s+)[\p{L}\p{N}]+)*$/u;

const NAMING_PREFIX_PATTERN = /\b(?:named|called|to)\s+$/iu;

export type StatedNameSpan = { from: number; end: number };

function isQuotedAt(text: string, start: number, end: number): boolean {
    const before = text[start - 1];
    const after = text[end];
    return (
        before !== undefined &&
        after !== undefined &&
        NAME_QUOTE_OPENERS.includes(before) &&
        NAME_QUOTE_CLOSERS.includes(after)
    );
}

function findQuotedSpans(text: string, name: string): StatedNameSpan[] {
    const lowerText = text.toLowerCase();
    const lowerName = name.toLowerCase();
    const spans: StatedNameSpan[] = [];
    let cursor = 0;
    while (cursor <= lowerText.length - lowerName.length) {
        const index = lowerText.indexOf(lowerName, cursor);
        if (index < 0) {
            break;
        }
        const end = index + name.length;
        if (isQuotedAt(text, index, end)) {
            spans.push({ from: index - 1, end: end + 1 });
            cursor = end + 1;
        } else {
            cursor = index + 1;
        }
    }
    return spans;
}

function findWholeWordSpans(text: string, name: string): StatedNameSpan[] {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, 'giu');
    return Array.from(text.matchAll(pattern), (match) => ({
        from: match.index,
        end: match.index + match[0].length,
    }));
}

/**
 * Every span in `text` where the batch's stated `name` stands as that object's name: quoted occurrences
 * first (covering the enclosing quotes), then unquoted whole-token hits preceded by `named`, `called`
 * or `to`. When `allowUnmarkedWordMatch` is set, plain standalone/repeated occurrences fall back to
 * whole-token matches so clauses stating only the name ("Kick-In, rename Bass to Kick-In") still read it.
 */
export function findStatedNameSpans(
    text: string,
    name: string,
    options?: { allowUnmarkedWordMatch?: boolean }
): StatedNameSpan[] {
    if (name.length === 0) {
        return [];
    }
    const quoted = findQuotedSpans(text, name);
    if (quoted.length > 0) {
        return quoted;
    }
    if (!PLAIN_NAME.test(name)) {
        return [];
    }
    const wholeWord = findWholeWordSpans(text, name);
    const prefixed = wholeWord.filter((span) => NAMING_PREFIX_PATTERN.test(text.slice(0, span.from)));
    if (prefixed.length > 0) {
        return prefixed;
    }
    return options?.allowUnmarkedWordMatch === true ? wholeWord : [];
}
