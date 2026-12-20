import { startsNameWord } from './startsNameWord';

/** A run of letters, with the marks a decomposed letter carries, or a run of digits. */
const LETTER_OR_DIGIT_RUN = /[\p{L}\p{M}]+|\p{N}+/gu;

/**
 * The name's whole words, lowercased: its runs of letters and of digits, a letter run split where a
 * capital starts a word ("bass" and "guitar" for BassGuitar, "guitar" and "1" for Guitar1).
 */
export function listNameWords(name: string): string[] {
    const words: string[] = [];
    for (const run of name.matchAll(LETTER_OR_DIGIT_RUN)) {
        let start = run.index;
        const end = run.index + run[0].length;
        for (let index = start + 1; index < end; index += 1) {
            if (/\p{L}/u.test(name[index] ?? '') && startsNameWord(name, index)) {
                words.push(name.slice(start, index).toLowerCase());
                start = index;
            }
        }
        words.push(name.slice(start, end).toLowerCase());
    }
    return words;
}
