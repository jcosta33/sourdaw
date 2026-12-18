import { MASKED_QUOTATION } from './hasMaskedQuotation';

/** A word that makes the quotation after it the name an owned command gives what it creates. */
const NAMING_WORD_AT_END = /\b(?:named|called|titled)\s*$/iu;

/**
 * Whether the text holds a masked quotation that no naming word introduces. Quoted words may say
 * anything, so only one that is the name an owned command gives ("named 'Drop'") is readable.
 */
export function hasUnlabelledQuotation(text: string): boolean {
    return Array.from(text.matchAll(MASKED_QUOTATION)).some(
        (quotation) => !NAMING_WORD_AT_END.test(text.slice(0, quotation.index))
    );
}
