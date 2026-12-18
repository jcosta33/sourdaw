import { STRESSING_ADVERB } from './constraintClauseWords';
import { UNMEASURED_COMPARATIVE, WORD_END, WORD_START } from './constraintDirections';

/**
 * The comparative has no leading word start of its own, so "ouder" would read inside "louder" unanchored.
 * A stressing adverb is no move, though "ever" ends in "er": "punchier or ever louder" names one.
 */
const UNMEASURED_WORD = new RegExp(
    String.raw`${WORD_START}(?!${STRESSING_ADVERB}${WORD_END})(${UNMEASURED_COMPARATIVE})`,
    'giu'
);

/** Every comparative naming no measured quality in a move list, whole words only: "punchier, harsher or louder" names two. */
export function readUnmeasuredWords(text: string): string[] {
    return Array.from(text.matchAll(UNMEASURED_WORD), (word) => word[1] ?? '');
}
