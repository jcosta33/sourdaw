const SEPARATOR = /[\s,]/u;
const CONNECTIVE = /\b(?:and|then)$/iu;
/** The longest connective and the character before it, which the word boundary reads. */
const CONNECTIVE_WINDOW = 'then'.length + 1;

function skipSeparatorsBack(text: string, end: number): number {
    let index = end;
    while (index > 0 && SEPARATOR.test(text.charAt(index - 1))) {
        index -= 1;
    }
    return index;
}

/**
 * The stretch of whitespace, commas and at most one "and" or "then" that closes a text: where it starts, and
 * whether it holds a comma or a connective. It walks back from the end, because a pattern anchored there
 * retries from every position of a long run of spaces.
 */
export function readTrailingConnective(text: string): { start: number; joins: boolean } {
    const end = skipSeparatorsBack(text, text.length);
    const connective = CONNECTIVE.exec(text.slice(Math.max(0, end - CONNECTIVE_WINDOW), end));
    if (connective === null) {
        return { start: end, joins: text.slice(end).includes(',') };
    }
    return { start: skipSeparatorsBack(text, end - connective[0].length), joins: true };
}
