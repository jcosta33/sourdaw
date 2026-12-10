import { UNMEASURED_COMPARATIVE } from './constraintDirections';
import { UNMEASURED_MEMBER } from './readSkippedTerms';

const UNMEASURED_TERM = new RegExp(String.raw`${UNMEASURED_MEMBER}(${UNMEASURED_COMPARATIVE})`, 'giu');

/** The comparatives naming no measured quality that the list members in `text` carry: "or harsher" names "harsher". */
export function readUnmeasuredTerms(text: string): string[] {
    return Array.from(text.matchAll(UNMEASURED_TERM), (term) => term[1] ?? '');
}
