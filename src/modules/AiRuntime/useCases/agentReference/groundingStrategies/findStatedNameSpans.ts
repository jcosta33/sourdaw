/** A quotation mark around a name the refinement states. */
export const NAME_QUOTE_OPENERS = '"“‘\'«`';
export const NAME_QUOTE_CLOSERS = '"”’\'»`';

/**
 * A name written without quotes whose marks all sit inside it ("Kick-In", "Kick/Snare", "Kick & Snare"):
 * words joined by a hyphen, slash, period or apostrophe that touch letters on both sides, a spaced
 * ampersand or spaces. Any other mark, a spaced dash above all, may end the name and state something else.
 */
const PLAIN_NAME = /^[\p{L}\p{N}\p{M}]+(?:(?:[-/.'’]|\s+&\s+|\s+)[\p{L}\p{N}\p{M}]+)*$/u;

const NAMING_PREFIX_PATTERN = /\b(?:named|called|to)\s+$/iu;

type StatedNameSpan = { from: number; end: number };

function findClosingQuote(text: string, open: number, lowerName: string): number | null {
    const maxClose = Math.min(text.length - 1, open + Math.max(lowerName.length * 4, 16) + 4);
    for (let close = open + 2; close <= maxClose; close += 1) {
        const closing = text[close];
        if (closing === undefined || !NAME_QUOTE_CLOSERS.includes(closing)) {
            continue;
        }
        if (
            text
                .slice(open + 1, close)
                .normalize('NFC')
                .toLowerCase() === lowerName
        ) {
            return close;
        }
    }
    return null;
}

function findQuotedSpans(text: string, lowerName: string): StatedNameSpan[] {
    const spans: StatedNameSpan[] = [];
    for (let open = 0; open < text.length; open += 1) {
        const opening = text[open];
        if (opening === undefined || !NAME_QUOTE_OPENERS.includes(opening)) {
            continue;
        }
        const close = findClosingQuote(text, open, lowerName);
        if (close !== null) {
            spans.push({ from: open, end: close + 1 });
            open = close;
        }
    }
    return spans;
}

function findWholeWordSpans(text: string, lowerName: string): StatedNameSpan[] {
    const wordTokens = Array.from(text.matchAll(/[\p{L}\p{N}\p{M}]+/gu), (match) => ({
        from: match.index,
        end: match.index + match[0].length,
    }));
    const targetTokenCount = Array.from(lowerName.matchAll(/[\p{L}\p{N}\p{M}]+/gu)).length;
    if (targetTokenCount === 0 || wordTokens.length < targetTokenCount) {
        return [];
    }
    const spans: StatedNameSpan[] = [];
    for (let index = 0; index <= wordTokens.length - targetTokenCount; index += 1) {
        const first = wordTokens[index];
        const last = wordTokens[index + targetTokenCount - 1];
        if (first === undefined || last === undefined) {
            continue;
        }
        if (text.slice(first.from, last.end).normalize('NFC').toLowerCase() === lowerName) {
            spans.push({ from: first.from, end: last.end });
            index += targetTokenCount - 1;
        }
    }
    return spans;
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
): Array<{ from: number; end: number }> {
    if (name.length === 0) {
        return [];
    }
    const composedName = name.normalize('NFC');
    const lowerName = composedName.toLowerCase();
    const quoted = findQuotedSpans(text, lowerName);
    if (!PLAIN_NAME.test(composedName)) {
        return quoted;
    }
    const nonOverlappingWholeWords = findWholeWordSpans(text, lowerName).filter(
        (span) => !quoted.some((quote) => span.from < quote.end && quote.from < span.end)
    );
    const prefixed = nonOverlappingWholeWords.filter((span) => NAMING_PREFIX_PATTERN.test(text.slice(0, span.from)));
    const marked = [...quoted, ...prefixed].toSorted((left, right) => left.from - right.from);
    if (marked.length > 0) {
        return marked;
    }
    return options?.allowUnmarkedWordMatch === true ? nonOverlappingWholeWords : [];
}
