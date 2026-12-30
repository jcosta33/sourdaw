/**
 * Dependency-free lexical scanners shared by the trusted snapshot's import checks.
 *
 * The launcher and its pinned modules read source text, not a parsed module graph, so these
 * scanners walk strings, templates, comments, regular expressions and delimiters themselves. They
 * import nothing so a source module can reuse them inside a snapshot that has no packages.
 */

export const REGEX_PREFIX_KEYWORDS = new Set([
    'return',
    'case',
    'default',
    'else',
    'of',
    'in',
    'throw',
    'yield',
    'await',
    'typeof',
    'void',
    'delete',
    'new',
    'do',
]);

export const CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

export const REGEX_PREFIX_PUNCTUATION = new Set([
    '(',
    '[',
    '{',
    ',',
    ';',
    ':',
    '=',
    '!',
    '?',
    '&',
    '|',
    '^',
    '~',
    '+',
    '-',
    '*',
    '/',
    '%',
    '<',
    '>',
]);

export function skipComment(source: string, index: number): number | undefined {
    if (source[index] !== '/') {
        return undefined;
    }
    if (source[index + 1] === '/') {
        let cursor = index + 2;
        while (
            cursor < source.length &&
            source[cursor] !== '\n' &&
            source[cursor] !== '\r' &&
            source[cursor] !== '\u2028' &&
            source[cursor] !== '\u2029'
        ) {
            cursor += 1;
        }
        return cursor;
    }
    if (source[index + 1] === '*') {
        const close = source.indexOf('*/', index + 2);
        return close === -1 ? source.length : close + 2;
    }
    return undefined;
}

export function skipQuoted(source: string, index: number, quote: string): number {
    let cursor = index + 1;
    while (cursor < source.length) {
        const ch = source[cursor];
        if (ch === '\\') {
            cursor += 2;
            continue;
        }
        if (ch === quote) {
            return cursor + 1;
        }
        if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') {
            return cursor;
        }
        cursor += 1;
    }
    return source.length;
}

export function skipRegexLiteral(source: string, start: number, end: number): number {
    let cursor = start + 1;
    let inCharClass = false;
    while (cursor < end) {
        const ch = source[cursor];
        if (ch === '\\') {
            cursor += 2;
            continue;
        }
        if (ch === '[') {
            inCharClass = true;
            cursor += 1;
            continue;
        }
        if (ch === ']') {
            inCharClass = false;
            cursor += 1;
            continue;
        }
        if (ch === '/' && !inCharClass) {
            cursor += 1;
            while (cursor < end && /[a-z]/iu.test(source[cursor] ?? '')) {
                cursor += 1;
            }
            return cursor;
        }
        if (ch === '\n' || ch === '\r') {
            return cursor;
        }
        cursor += 1;
    }
    return end;
}

export function skipTemplateLiteral(source: string, start: number, end: number): number {
    let cursor = start + 1;
    while (cursor < end) {
        const ch = source[cursor];
        if (ch === '\\') {
            cursor += 2;
            continue;
        }
        if (ch === '`') {
            return cursor + 1;
        }
        if (ch === '$' && source[cursor + 1] === '{') {
            cursor = skipDelimited(source, cursor + 2, end, '{', '}') ?? end;
            continue;
        }
        cursor += 1;
    }
    return end;
}

export function readQuotedAt(source: string, index: number): { value: string; end: number } | undefined {
    const quote = source[index];
    if (quote !== "'" && quote !== '"') {
        return undefined;
    }
    let cursor = index + 1;
    let value = '';
    while (cursor < source.length) {
        const ch = source[cursor];
        if (ch === '\\') {
            if (cursor + 1 >= source.length) {
                return undefined;
            }
            value += source[cursor + 1];
            cursor += 2;
            continue;
        }
        if (ch === quote) {
            return { value, end: cursor + 1 };
        }
        if (ch === '\n' || ch === '\r') {
            return undefined;
        }
        value += ch;
        cursor += 1;
    }
    return undefined;
}

export function readStaticTemplateAt(source: string, index: number): { value: string; end: number } | undefined {
    if (source[index] !== '`') {
        return undefined;
    }
    let cursor = index + 1;
    let value = '';
    while (cursor < source.length) {
        const ch = source[cursor];
        if (ch === '\\') {
            if (cursor + 1 >= source.length) {
                return undefined;
            }
            value += source[cursor + 1];
            cursor += 2;
            continue;
        }
        if (ch === '`') {
            return { value, end: cursor + 1 };
        }
        if (ch === '$' && source[cursor + 1] === '{') {
            return undefined;
        }
        value += ch;
        cursor += 1;
    }
    return undefined;
}

export function skipWsAndComments(source: string, index: number): number {
    let cursor = index;
    while (cursor < source.length) {
        const commentEnd = skipComment(source, cursor);
        if (commentEnd !== undefined) {
            cursor = commentEnd;
            continue;
        }
        if (/\s/u.test(source[cursor] ?? '')) {
            cursor += 1;
            continue;
        }
        break;
    }
    return cursor;
}

export function isIdentStart(ch: string | undefined): boolean {
    return ch !== undefined && /[A-Za-z_$]/u.test(ch);
}

export function isIdentContinue(ch: string | undefined): boolean {
    return ch !== undefined && /[A-Za-z0-9_$]/u.test(ch);
}

export function readIdentEnd(source: string, start: number): number {
    let cursor = start + 1;
    while (cursor < source.length && isIdentContinue(source[cursor])) {
        cursor += 1;
    }
    return cursor;
}

export function matchWord(source: string, index: number, word: string): boolean {
    return source.startsWith(word, index) && !isIdentContinue(source[index + word.length]);
}

export function isPrecededByIdentOrMember(source: string, index: number): boolean {
    if (index > 0 && isIdentContinue(source[index - 1])) {
        return true;
    }
    let cursor = index - 1;
    while (cursor >= 0 && (source[cursor] === ' ' || source[cursor] === '\t')) {
        cursor -= 1;
    }
    if (cursor < 0) {
        return false;
    }
    if (source[cursor] === '#') {
        return true;
    }
    if (source[cursor] === '.') {
        return !(source[cursor - 1] === '.' && source[cursor - 2] === '.');
    }
    return false;
}

type DelimiterState = {
    index: number;
    depth: number;
    canStartRegex: boolean;
    pendingControlHeader: boolean;
    parenIsControlHeader: boolean[];
};

/**
 * Skips a balanced `(...)` or `{...}` region. JavaScript's grammar decides whether `/` starts a
 * regular expression, so the walk tracks the same regex-prefix state the import scanner does.
 */
export function skipDelimited(
    source: string,
    start: number,
    end: number,
    openChar: '(' | '{',
    closeChar: ')' | '}'
): number | undefined {
    const state: DelimiterState = {
        index: start,
        depth: 1,
        canStartRegex: true,
        pendingControlHeader: false,
        parenIsControlHeader: [],
    };
    while (state.index < end) {
        const finished = stepDelimited(source, end, openChar, closeChar, state);
        if (finished !== undefined) {
            return finished;
        }
    }
    return undefined;
}

function stepDelimited(
    source: string,
    end: number,
    openChar: '(' | '{',
    closeChar: ')' | '}',
    state: DelimiterState
): number | undefined {
    if (consumeDelimiterTrivia(source, state)) {
        return undefined;
    }
    if (consumeDelimiterLiteral(source, end, state)) {
        return undefined;
    }
    const ch = source[state.index];
    if (ch === openChar) {
        state.depth += 1;
        if (ch === '(') {
            state.parenIsControlHeader.push(state.pendingControlHeader);
        }
        state.pendingControlHeader = false;
        state.canStartRegex = true;
        state.index += 1;
        return undefined;
    }
    if (ch === closeChar) {
        state.depth -= 1;
        if (state.depth === 0) {
            return state.index + 1;
        }
        state.canStartRegex = ch === ')' ? (state.parenIsControlHeader.pop() ?? false) : false;
        state.pendingControlHeader = false;
        state.index += 1;
        return undefined;
    }
    if (ch === '(') {
        state.parenIsControlHeader.push(state.pendingControlHeader);
        state.pendingControlHeader = false;
        state.canStartRegex = true;
        state.index += 1;
        return undefined;
    }
    if (ch === ')') {
        state.canStartRegex = state.parenIsControlHeader.pop() ?? false;
        state.pendingControlHeader = false;
        state.index += 1;
        return undefined;
    }
    if (ch === '=' && source[state.index + 1] === '>') {
        state.canStartRegex = true;
        state.pendingControlHeader = false;
        state.index += 2;
        return undefined;
    }
    if (isIdentStart(ch)) {
        consumeDelimiterWord(source, state);
        return undefined;
    }
    state.canStartRegex = REGEX_PREFIX_PUNCTUATION.has(ch ?? '');
    state.pendingControlHeader = false;
    state.index += 1;
    return undefined;
}

function consumeDelimiterTrivia(source: string, state: DelimiterState): boolean {
    const commentEnd = skipComment(source, state.index);
    if (commentEnd !== undefined) {
        state.index = commentEnd;
        return true;
    }
    const ch = source[state.index];
    if (ch === undefined || /\s/u.test(ch)) {
        state.index += 1;
        return true;
    }
    return false;
}

function consumeDelimiterLiteral(source: string, end: number, state: DelimiterState): boolean {
    const ch = source[state.index];
    if (ch === "'" || ch === '"') {
        state.index = skipQuoted(source, state.index, ch);
        state.canStartRegex = false;
        state.pendingControlHeader = false;
        return true;
    }
    if (ch === '`') {
        state.index = skipTemplateLiteral(source, state.index, end);
        state.canStartRegex = false;
        state.pendingControlHeader = false;
        return true;
    }
    if (ch === '/' && state.canStartRegex) {
        state.index = skipRegexLiteral(source, state.index, end);
        state.canStartRegex = false;
        state.pendingControlHeader = false;
        return true;
    }
    return false;
}

function consumeDelimiterWord(source: string, state: DelimiterState): void {
    const wordEnd = readIdentEnd(source, state.index);
    if (isPrecededByIdentOrMember(source, state.index)) {
        state.canStartRegex = false;
        state.pendingControlHeader = false;
    } else {
        const word = source.slice(state.index, wordEnd);
        if (CONTROL_HEADER_KEYWORDS.has(word)) {
            state.pendingControlHeader = true;
            state.canStartRegex = false;
        } else if (word === 'await' && state.pendingControlHeader) {
            state.canStartRegex = true;
        } else {
            state.pendingControlHeader = false;
            state.canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
        }
    }
    state.index = wordEnd;
}
