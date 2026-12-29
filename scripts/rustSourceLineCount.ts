type RustLexicalState =
    | { kind: 'code' }
    | { kind: 'block'; depth: number }
    | { kind: 'string' }
    | { kind: 'raw'; hashes: number };

const characterLiteral = /^'(?:[^'\\\r\n]|\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|[^\r\n]))'/u;
const rawStringStart = /^(?:br|cr|r)(#*)"/u;

/** Counts nonblank Rust source lines outside comments. */
export function countRustSourceLines(path: string, source: string): number {
    let state: RustLexicalState = { kind: 'code' };
    let count = 0;

    for (const line of source.replace(/^\uFEFF/u, '').split(/\r\n|[\r\n]/u)) {
        let hasCode = false;
        let index = 0;

        while (index < line.length) {
            const rest = line.slice(index);

            if (state.kind === 'block') {
                if (rest.startsWith('/*')) {
                    state = { kind: 'block', depth: state.depth + 1 };
                    index += 2;
                } else if (rest.startsWith('*/')) {
                    state = state.depth === 1 ? { kind: 'code' } : { kind: 'block', depth: state.depth - 1 };
                    index += 2;
                } else {
                    index++;
                }
                continue;
            }

            if (state.kind === 'raw') {
                const end = '"' + '#'.repeat(state.hashes);
                if (rest.startsWith(end)) {
                    hasCode = true;
                    state = { kind: 'code' };
                    index += end.length;
                } else {
                    if (line[index]?.trim()) {
                        hasCode = true;
                    }
                    index++;
                }
                continue;
            }

            if (state.kind === 'string') {
                if (rest.startsWith('\\')) {
                    hasCode = true;
                    index += 2;
                } else if (rest.startsWith('"')) {
                    hasCode = true;
                    state = { kind: 'code' };
                    index++;
                } else {
                    if (line[index]?.trim()) {
                        hasCode = true;
                    }
                    index++;
                }
                continue;
            }

            if (rest.startsWith('//')) {
                break;
            }
            if (rest.startsWith('/*')) {
                state = { kind: 'block', depth: 1 };
                index += 2;
                continue;
            }

            const raw = /[\p{L}\p{N}_]/u.test(line[index - 1] ?? '') ? null : rest.match(rawStringStart);
            if (raw?.[1] !== undefined) {
                hasCode = true;
                state = { kind: 'raw', hashes: raw[1].length };
                index += raw[0].length;
                continue;
            }

            const character = rest.match(characterLiteral);
            if (character) {
                hasCode = true;
                index += character[0].length;
                continue;
            }

            if (rest.startsWith('"')) {
                state = { kind: 'string' };
            }
            if (line[index]?.trim()) {
                hasCode = true;
            }
            index++;
        }

        if (hasCode) {
            count++;
        }
    }

    if (state.kind !== 'code') {
        throw new Error('Cannot measure Rust source ' + JSON.stringify(path) + ': unclosed ' + state.kind + '.');
    }
    return count;
}
