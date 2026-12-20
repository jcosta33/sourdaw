/**
 * Every match of a global pattern in a text, read through the pattern itself. `matchAll` makes a copy of
 * its pattern on each call, and a copy of one of the constraint readers' large patterns is compiled
 * again, which costs far more than the match; reading the one module-level pattern keeps its compiled
 * code. The pattern's `lastIndex` is left at zero, and a match is read in full before any caller uses it.
 */
export function matchesOf(pattern: RegExp, text: string): RegExpExecArray[] {
    const matches: RegExpExecArray[] = [];
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
        matches.push(match);
        if (match[0] === '') {
            pattern.lastIndex += pattern.unicode && (text.codePointAt(pattern.lastIndex) ?? 0) > 0xffff ? 2 : 1;
        }
    }
    pattern.lastIndex = 0;
    return matches;
}
