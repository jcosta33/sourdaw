type RustLexicalState =
    | { kind: 'code' }
    | { kind: 'block'; depth: number }
    | { kind: 'invalid-character' }
    | { kind: 'string' }
    | { kind: 'raw'; hashes: number };

type ScanStep = { state: RustLexicalState; index: number; code: boolean };

const characterLiteral = /^'(?:[^'\\\r\n]|\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|['"\\nrt0]))'/u;
const lifetime = /^'(?:r#[_\p{XID_Start}][_\p{XID_Continue}]*|[_\p{XID_Start}][_\p{XID_Continue}]*)/u;
const rawIdentifier = /^r#[_\p{XID_Start}][_\p{XID_Continue}]*/u;
const rawStringStart = /^(?:br|cr|r)(#*)"/u;

function scanBlock(line: string, start: number, depth: number): ScanStep {
    let index = start;
    while (index < line.length) {
        if (line.startsWith('/*', index)) {
            depth++;
            index += 2;
        } else if (line.startsWith('*/', index)) {
            depth--;
            index += 2;
            if (depth === 0) {
                return { state: { kind: 'code' }, index, code: false };
            }
        } else {
            index++;
        }
    }
    return { state: { kind: 'block', depth }, index, code: false };
}

function scanString(
    line: string,
    start: number,
    state: Extract<RustLexicalState, { kind: 'string' | 'raw' }>
): ScanStep {
    let index = start;
    let code = false;
    const end = state.kind === 'raw' ? `"${'#'.repeat(state.hashes)}` : '"';

    while (index < line.length) {
        if (line.startsWith(end, index)) {
            return { state: { kind: 'code' }, index: index + end.length, code: true };
        }
        if (state.kind === 'string' && line[index] === '\\') {
            code = true;
            index += 2;
        } else {
            if (line[index]?.trim()) {
                code = true;
            }
            index++;
        }
    }
    return { state, index, code };
}

function scanCode(line: string, index: number): ScanStep {
    const rest = line.slice(index);
    if (rest.startsWith('//')) {
        return { state: { kind: 'code' }, index: line.length, code: false };
    }
    if (rest.startsWith('/*')) {
        return { state: { kind: 'block', depth: 1 }, index: index + 2, code: false };
    }

    const continuation = /[_\p{XID_Continue}]$/u.test(line.slice(0, index));
    if (!continuation) {
        if (rest.startsWith("b'")) {
            const byte = rest.slice(1).match(characterLiteral);
            if (!byte) {
                return { state: { kind: 'invalid-character' }, index: line.length, code: false };
            }
            return { state: { kind: 'code' }, index: index + 1 + byte[0].length, code: true };
        }
        const identifier = rest.match(rawIdentifier);
        if (identifier) {
            return { state: { kind: 'code' }, index: index + identifier[0].length, code: true };
        }
        const raw = rest.match(rawStringStart);
        if (raw?.[1] !== undefined) {
            return { state: { kind: 'raw', hashes: raw[1].length }, index: index + raw[0].length, code: true };
        }
    }

    const character = rest.match(characterLiteral);
    if (character) {
        return { state: { kind: 'code' }, index: index + character[0].length, code: true };
    }
    if (rest[0] === "'") {
        const token = rest.match(lifetime);
        if (token) {
            return { state: { kind: 'code' }, index: index + token[0].length, code: true };
        }
        return { state: { kind: 'invalid-character' }, index: line.length, code: false };
    }
    if (rest.startsWith('"')) {
        return { state: { kind: 'string' }, index: index + 1, code: true };
    }
    return { state: { kind: 'code' }, index: index + 1, code: Boolean(line[index]?.trim()) };
}

function scanLine(line: string, initial: RustLexicalState): { state: RustLexicalState; code: boolean } {
    let state = initial;
    let index = 0;
    let code = false;

    while (index < line.length) {
        let step: ScanStep;
        if (state.kind === 'invalid-character') {
            return { state, code };
        }
        if (state.kind === 'block') {
            step = scanBlock(line, index, state.depth);
        } else if (state.kind === 'string' || state.kind === 'raw') {
            step = scanString(line, index, state);
        } else {
            step = scanCode(line, index);
        }
        state = step.state;
        index = step.index;
        if (step.code) {
            code = true;
        }
    }
    return { state, code };
}

/** Counts nonblank Rust source lines outside comments. */
export function countRustSourceLines(path: string, source: string): number {
    let state: RustLexicalState = { kind: 'code' };
    let count = 0;

    for (const line of source.replace(/^\uFEFF/u, '').split(/\r\n|[\r\n]/u)) {
        const result = scanLine(line, state);
        state = result.state;
        if (result.code) {
            count++;
        }
    }

    if (state.kind === 'invalid-character') {
        throw new Error(`Cannot measure Rust source ${JSON.stringify(path)}: incomplete character literal.`);
    }
    if (state.kind !== 'code') {
        throw new Error(`Cannot measure Rust source ${JSON.stringify(path)}: unclosed ${state.kind}.`);
    }
    return count;
}
