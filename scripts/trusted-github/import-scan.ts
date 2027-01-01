import { posix } from 'node:path';

import {
    CONTROL_HEADER_KEYWORDS,
    REGEX_PREFIX_KEYWORDS,
    REGEX_PREFIX_PUNCTUATION,
    isIdentStart,
    isPrecededByIdentOrMember,
    matchWord,
    readIdentEnd,
    readQuotedAt,
    readStaticTemplateAt,
    skipComment,
    skipDelimited,
    skipQuoted,
    skipRegexLiteral,
    skipWsAndComments,
} from './source-lexer.ts';

type ImportScanState = {
    index: number;
    depth: number | null;
    canStartRegex: boolean;
    pendingControlHeader: boolean;
    parenIsControlHeader: boolean[];
    specifiers: Set<string>;
};

/**
 * Every static shape that names a module: a `from '...'` clause, a side-effect `import '...'`
 * statement, dynamic `import(...)` (including static template literals and parenthesized
 * specifiers), `import.meta.resolve(...)`, `require(...)` / `require.resolve(...)`, and chained
 * `createRequire(...)('...')`.
 *
 * Specifiers are collected by walking syntax, not by regex over raw source. Comments and the contents
 * of string and template literals cannot contribute; only real import/require forms at code depth can.
 * Computed dynamic specifiers cannot be resolved by this static syntax scan and are outside its
 * guarantee.
 */
export function snapshotImportSpecifiers(source: string): string[] {
    const specifiers = new Set<string>();
    scanImportSpecifiers(source, 0, source.length, specifiers, false);
    return [...specifiers];
}

function scanImportSpecifiers(
    source: string,
    start: number,
    end: number,
    specifiers: Set<string>,
    stopAtDepthZero: boolean
): number {
    const state: ImportScanState = {
        index: start,
        depth: stopAtDepthZero ? 1 : null,
        canStartRegex: true,
        pendingControlHeader: false,
        parenIsControlHeader: [],
        specifiers,
    };
    while (state.index < end) {
        const finished = stepImportScan(source, end, state);
        if (finished !== undefined) {
            return finished;
        }
    }
    return state.index;
}

function stepImportScan(source: string, end: number, state: ImportScanState): number | undefined {
    if (consumeImportTrivia(source, state)) {
        return undefined;
    }
    if (consumeImportLiteral(source, end, state)) {
        return undefined;
    }
    const ch = source.charAt(state.index);
    const depth = consumeImportDepth(ch, state);
    if (typeof depth === 'number') {
        return depth;
    }
    if (depth === 'consumed') {
        return undefined;
    }
    if (consumeImportDelimiter(source, ch, state)) {
        return undefined;
    }
    if (isIdentStart(ch)) {
        consumeImportIdentifier(source, state);
        return undefined;
    }
    if (ch >= '0' && ch <= '9') {
        consumeImportNumber(source, end, state);
        return undefined;
    }
    stepImportPunctuation(ch, state);
    return undefined;
}

function consumeImportDepth(ch: string, state: ImportScanState): 'unhandled' | 'consumed' | number {
    if (state.depth === null) {
        return 'unhandled';
    }
    if (ch === '{') {
        state.depth += 1;
        state.canStartRegex = true;
        state.pendingControlHeader = false;
        state.index += 1;
        return 'consumed';
    }
    if (ch === '}') {
        state.depth -= 1;
        if (state.depth === 0) {
            return state.index + 1;
        }
        state.canStartRegex = false;
        state.pendingControlHeader = false;
        state.index += 1;
        return 'consumed';
    }
    return 'unhandled';
}

function consumeImportDelimiter(source: string, ch: string, state: ImportScanState): boolean {
    if (ch === '(') {
        state.parenIsControlHeader.push(state.pendingControlHeader);
        state.pendingControlHeader = false;
        state.canStartRegex = true;
        state.index += 1;
        return true;
    }
    if (ch === ')') {
        state.canStartRegex = state.parenIsControlHeader.pop() ?? false;
        state.pendingControlHeader = false;
        state.index += 1;
        return true;
    }
    if (ch !== '=') {
        return false;
    }
    if (source.charAt(state.index + 1) !== '>') {
        return false;
    }
    state.canStartRegex = true;
    state.pendingControlHeader = false;
    state.index += 2;
    return true;
}

function consumeImportIdentifier(source: string, state: ImportScanState): void {
    if (!isPrecededByIdentOrMember(source, state.index)) {
        consumeImportWord(source, state);
        return;
    }
    state.index = readIdentEnd(source, state.index);
    state.canStartRegex = false;
    state.pendingControlHeader = false;
}

function consumeImportNumber(source: string, end: number, state: ImportScanState): void {
    let cursor = state.index;
    while (cursor < end && /[0-9A-Za-z_.$]/u.test(source.charAt(cursor))) {
        cursor += 1;
    }
    state.index = cursor;
    state.canStartRegex = false;
    state.pendingControlHeader = false;
}

function stepImportPunctuation(ch: string, state: ImportScanState): void {
    state.canStartRegex = REGEX_PREFIX_PUNCTUATION.has(ch);
    state.pendingControlHeader = false;
    state.index += 1;
}

function consumeImportTrivia(source: string, state: ImportScanState): boolean {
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

function consumeImportLiteral(source: string, end: number, state: ImportScanState): boolean {
    const ch = source[state.index];
    if (ch === "'" || ch === '"') {
        state.index = skipQuoted(source, state.index, ch);
        state.canStartRegex = false;
        state.pendingControlHeader = false;
        return true;
    }
    if (ch === '`') {
        state.index = scanTemplateLiteral(source, state.index, end, state.specifiers);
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

function consumeImportWord(source: string, state: ImportScanState): void {
    const wordEnd = readIdentEnd(source, state.index);
    const word = source.slice(state.index, wordEnd);
    if (word === 'from') {
        const literal = readQuotedAt(source, skipWsAndComments(source, wordEnd));
        if (literal !== undefined) {
            state.specifiers.add(literal.value);
            state.index = literal.end;
            state.canStartRegex = false;
            state.pendingControlHeader = false;
            return;
        }
    } else if (word === 'import') {
        const parsed = readImportForm(source, wordEnd);
        if (parsed !== undefined) {
            state.specifiers.add(parsed.value);
            state.index = parsed.end;
            state.canStartRegex = false;
            state.pendingControlHeader = false;
            return;
        }
    } else if (word === 'require') {
        const parsed = readRequireForm(source, wordEnd);
        if (parsed !== undefined) {
            state.specifiers.add(parsed.value);
            state.index = parsed.end;
            state.canStartRegex = false;
            state.pendingControlHeader = false;
            return;
        }
    } else if (word === 'createRequire') {
        const parsed = readCreateRequireForm(source, wordEnd);
        if (parsed !== undefined) {
            state.specifiers.add(parsed.value);
            state.index = parsed.end;
            state.canStartRegex = false;
            state.pendingControlHeader = false;
            return;
        }
    }
    if (CONTROL_HEADER_KEYWORDS.has(word)) {
        state.pendingControlHeader = true;
        state.canStartRegex = false;
    } else if (word === 'await' && state.pendingControlHeader) {
        state.canStartRegex = true;
    } else {
        state.pendingControlHeader = false;
        state.canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
    }
    state.index = wordEnd;
}

function scanTemplateLiteral(source: string, index: number, end: number, specifiers: Set<string>): number {
    let cursor = index + 1;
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
            cursor = scanImportSpecifiers(source, cursor + 2, end, specifiers, true);
            continue;
        }
        cursor += 1;
    }
    return end;
}

function readImportMetaForm(source: string, dot: number | undefined): { value: string; end: number } | undefined {
    if (dot === undefined) {
        return undefined;
    }
    const afterDot = skipWsAndComments(source, dot);
    if (!matchWord(source, afterDot, 'meta')) {
        return undefined;
    }
    const metaDot = skipOptionalDot(source, skipWsAndComments(source, afterDot + 4));
    if (metaDot === undefined) {
        return undefined;
    }
    const afterMetaDot = skipWsAndComments(source, metaDot);
    if (!matchWord(source, afterMetaDot, 'resolve')) {
        return undefined;
    }
    const callOpen = skipOptionalCall(source, skipWsAndComments(source, afterMetaDot + 7));
    if (callOpen === undefined) {
        return undefined;
    }
    return readStaticCallArg(source, callOpen);
}

function readImportForm(source: string, afterImport: number): { value: string; end: number } | undefined {
    const next = skipWsAndComments(source, afterImport);
    if (source[next] === "'" || source[next] === '"') {
        return readQuotedAt(source, next);
    }
    if (source[next] === '(') {
        return readStaticCallArg(source, next);
    }
    return readImportMetaForm(source, skipOptionalDot(source, next));
}

function readRequireForm(source: string, afterRequire: number): { value: string; end: number } | undefined {
    const next = skipWsAndComments(source, afterRequire);
    const directCall = skipOptionalCall(source, next);
    if (directCall !== undefined) {
        return readStaticCallArg(source, directCall);
    }
    const dot = skipOptionalDot(source, next);
    if (dot !== undefined) {
        const afterDot = skipWsAndComments(source, dot);
        if (matchWord(source, afterDot, 'resolve')) {
            const callOpen = skipOptionalCall(source, skipWsAndComments(source, afterDot + 7));
            if (callOpen !== undefined) {
                return readStaticCallArg(source, callOpen);
            }
        }
    }
    return undefined;
}

function skipOptionalDot(source: string, index: number): number | undefined {
    if (source[index] === '.' && source[index + 1] !== '.') {
        return index + 1;
    }
    if (source[index] === '?' && source[index + 1] === '.' && source[index + 2] !== '.') {
        return index + 2;
    }
    return undefined;
}

function skipOptionalCall(source: string, index: number): number | undefined {
    if (source[index] === '(') {
        return index;
    }
    if (source[index] === '?' && source[index + 1] === '.' && source[index + 2] === '(') {
        return index + 2;
    }
    return undefined;
}

function readCreateRequireForm(source: string, afterName: number): { value: string; end: number } | undefined {
    const open = skipWsAndComments(source, afterName);
    if (source[open] !== '(') {
        return undefined;
    }
    const afterFirstCall = skipBalancedParens(source, open);
    if (afterFirstCall === undefined) {
        return undefined;
    }
    return readRequireForm(source, afterFirstCall);
}

function readStaticCallArg(source: string, openParen: number): { value: string; end: number } | undefined {
    let cursor = skipWsAndComments(source, openParen + 1);
    let innerParens = 0;
    while (source[cursor] === '(') {
        innerParens += 1;
        cursor = skipWsAndComments(source, cursor + 1);
    }
    const literal = source[cursor] === '`' ? readStaticTemplateAt(source, cursor) : readQuotedAt(source, cursor);
    if (literal === undefined) {
        return undefined;
    }
    let after = skipWsAndComments(source, literal.end);
    while (innerParens > 0 && source[after] === ')') {
        innerParens -= 1;
        after = skipWsAndComments(source, after + 1);
    }
    if (
        source[after] === ')' ||
        source[after] === ',' ||
        matchWord(source, after, 'as') ||
        matchWord(source, after, 'satisfies')
    ) {
        return { value: literal.value, end: after };
    }
    return undefined;
}

function skipBalancedParens(source: string, openParen: number): number | undefined {
    return skipDelimited(source, openParen + 1, source.length, '(', ')');
}

export function bareModuleSpecifiers(source: string): string[] {
    return snapshotImportSpecifiers(source).filter(
        (specifier) => !specifier.startsWith('.') && !specifier.startsWith('node:')
    );
}

export function localModuleDependencies(path: string, source: string): string[] {
    const dependencies = snapshotImportSpecifiers(source)
        .filter((specifier) => specifier.startsWith('.'))
        .map((specifier) => posix.normalize(posix.join(posix.dirname(path), specifier)));
    return [...new Set(dependencies)];
}
