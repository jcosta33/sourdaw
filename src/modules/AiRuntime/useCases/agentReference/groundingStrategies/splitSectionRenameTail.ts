import { blankQuotedLabels } from './blankQuotedLabels';

const RENAME_SEPARATOR_PATTERN = /(?<=\s)(?:to|as)(?=\s)/giu;

type SectionRenameTail = {
    oldText: string;
    newText: string;
};

/**
 * Splits a section rename tail at its sole unquoted "to" or "as" separator, preserving the original text on both
 * sides. Returns null when there are zero or multiple unquoted separators, or either side is empty.
 */
export function splitSectionRenameTail(tail: string): SectionRenameTail | null {
    const blanked = blankQuotedLabels(tail);
    const matches = Array.from(blanked.matchAll(RENAME_SEPARATOR_PATTERN));
    const [separator] = matches;
    if (matches.length !== 1 || separator === undefined) {
        return null;
    }

    const oldText = tail.slice(0, separator.index).trim();
    const newText = tail.slice(separator.index + separator[0].length).trim();
    if (oldText.length === 0) {
        return null;
    }
    if (newText.replaceAll(/[,:;.?!]+$/gu, '').trim().length === 0) {
        return null;
    }

    return { oldText, newText };
}
