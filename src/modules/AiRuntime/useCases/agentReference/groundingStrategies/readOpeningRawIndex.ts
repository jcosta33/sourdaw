import { WORD } from './chordReaderParts';
import { normalizePromptText } from './normalizePromptText';

/**
 * The intent index counts into the normalized text, which collapses runs of marks and spaces and drops the
 * name mask, so it falls before the phrase in the raw text. Normalization keeps word boundaries one to one:
 * the raw offset is the start of the raw word whose ordinal equals the number of words the normalized text
 * holds before the index. Null when the raw text has no such word.
 */
export function readOpeningRawIndex(text: string, normalizedIndex: number): number | null {
    const wordsBefore = Array.from(normalizePromptText(text).slice(0, normalizedIndex).matchAll(WORD)).length;
    return Array.from(text.matchAll(WORD))[wordsBefore]?.index ?? null;
}
