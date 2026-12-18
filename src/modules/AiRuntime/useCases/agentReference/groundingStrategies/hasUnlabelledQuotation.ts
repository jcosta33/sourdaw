import { MASKED_QUOTATION } from './hasMaskedQuotation';

/** A word that hands the quotation after it a role: a name, a label or an object it belongs to. */
const NAMING_WORD_AT_END =
    /\b(?:named|called|titled|labell?ed|track|clip|bus|marker|section|device|to|as|on|in|for|of|at|with|from|by)\s*$/iu;

/**
 * Whether the text holds a masked quotation that no naming word introduces. Quoted words may say
 * anything, so one that is not the name of an object ("named 'Drop'", "on 'Keys'") is unreadable.
 */
export function hasUnlabelledQuotation(text: string): boolean {
    return Array.from(text.matchAll(MASKED_QUOTATION)).some(
        (quotation) => !NAMING_WORD_AT_END.test(text.slice(0, quotation.index))
    );
}
