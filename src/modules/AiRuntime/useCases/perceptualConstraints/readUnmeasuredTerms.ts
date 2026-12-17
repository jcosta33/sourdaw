import { UNMEASURED_COMPARATIVE } from './constraintDirections';
import { UNMEASURED_MEMBER } from './readSkippedTerms';

const UNMEASURED_TERM = new RegExp(String.raw`${UNMEASURED_MEMBER}(${UNMEASURED_COMPARATIVE})`, 'giu');

/** The comparative has no leading word boundary of its own, so "ouder" would read inside "louder" unanchored. */
const UNMEASURED_WORD = new RegExp(String.raw`\b(${UNMEASURED_COMPARATIVE})`, 'giu');

/** Every comparative naming no measured quality in a move list, whole words only: "punchier, harsher or louder" names two. */
export function readUnmeasuredWords(text: string): string[] {
    return Array.from(text.matchAll(UNMEASURED_WORD), (word) => word[1] ?? '');
}

/** The comparatives naming no measured quality that the list members in `text` carry: "or harsher" names "harsher". */
export function readUnmeasuredTerms(text: string): string[] {
    return Array.from(text.matchAll(UNMEASURED_TERM), (term) => term[1] ?? '');
}
