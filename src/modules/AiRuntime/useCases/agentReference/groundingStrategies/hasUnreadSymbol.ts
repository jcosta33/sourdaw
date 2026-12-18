/**
 * A symbol character (emoji, arrows, signs): it can withdraw, negate or qualify the words around it, so no
 * reader consumes it. The square the project-name masking writes is a symbol too, but it only stands for a
 * name that was already read, so it is left out.
 */
const UNREAD_SYMBOL = /(?!□)\p{S}/u;

/** Whether the text holds a symbol character that no reader consumes. */
export function hasUnreadSymbol(text: string): boolean {
    return UNREAD_SYMBOL.test(text);
}
