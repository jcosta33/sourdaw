/**
 * The only characters a reader may pass over without reading: letters, numbers, whitespace, the square the
 * project-name masking writes (it stands for a name that was already read), and a closed set of punctuation.
 * Any other character (a symbol, a number sign, a slash, an asterisk, an at sign, a percent sign, a guillemet)
 * can withdraw, negate or qualify the words around it, and no reader consumes it, so it is unread. Only the
 * quotation marks `" “ ” ‘ ’ '` are in the set, because `findQuotedLabelSpans` recognises exactly those and the
 * quote checks govern them; a guillemet is read by no quote check, so it is not in the set.
 */
const READ_CHARACTER = /^[\p{L}\p{N}\s□,.;:!?()\-‐–—'’"“”‘]$/u;

/** Whether the text holds a character outside the closed set of read characters. */
export function hasUnreadMark(text: string): boolean {
    return Array.from(text).some((character) => !READ_CHARACTER.test(character));
}
