import { UNMEASURED_COMPARATIVE, WORD_START } from './constraintDirections';

/** The comparative has no leading word start of its own, so "ouder" would read inside "louder" unanchored. */
const UNMEASURED_WORD = new RegExp(String.raw`${WORD_START}(${UNMEASURED_COMPARATIVE})`, 'giu');

/** Every comparative naming no measured quality in a move list, whole words only: "punchier, harsher or louder" names two. */
export function readUnmeasuredWords(text: string): string[] {
    return Array.from(text.matchAll(UNMEASURED_WORD), (word) => word[1] ?? '');
}
