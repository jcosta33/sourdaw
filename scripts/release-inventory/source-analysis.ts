type ExecutableSourceMode = 'code' | 'line-comment' | 'block-comment' | 'single' | 'double' | 'template';

type ExecutableSourceState = {
    escaped: boolean;
    mode: ExecutableSourceMode;
};

function maskLineComment(output: string[], index: number, character: string, state: ExecutableSourceState): void {
    if (character === '\n') {
        state.mode = 'code';
        return;
    }
    output[index] = ' ';
}

function maskBlockComment(
    output: string[],
    index: number,
    character: string,
    next: string | undefined,
    state: ExecutableSourceState
): number {
    if (character === '\n') {
        output[index] = '\n';
    } else {
        output[index] = ' ';
    }
    if (character === '*' && next === '/') {
        output[index + 1] = ' ';
        state.mode = 'code';
        return 1;
    }
    return 0;
}

function maskQuotedCharacter(
    output: string[],
    index: number,
    character: string,
    state: ExecutableSourceState
): void {
    if (character === '\n') {
        output[index] = '\n';
    } else {
        output[index] = ' ';
    }
    if (state.escaped) {
        state.escaped = false;
        return;
    }
    if (character === '\\') {
        state.escaped = true;
        return;
    }
    if (
        (state.mode === 'single' && character === "'") ||
        (state.mode === 'double' && character === '"') ||
        (state.mode === 'template' && character === '`')
    ) {
        state.mode = 'code';
    }
}

function maskCodeCharacter(
    output: string[],
    index: number,
    character: string,
    next: string | undefined,
    state: ExecutableSourceState
): number {
    if (character === '/' && next === '/') {
        output[index] = ' ';
        output[index + 1] = ' ';
        state.mode = 'line-comment';
        return 1;
    }
    if (character === '/' && next === '*') {
        output[index] = ' ';
        output[index + 1] = ' ';
        state.mode = 'block-comment';
        return 1;
    }
    if (character === "'") {
        output[index] = ' ';
        state.mode = 'single';
        return 0;
    }
    if (character === '"') {
        output[index] = ' ';
        state.mode = 'double';
        return 0;
    }
    if (character === '`') {
        output[index] = ' ';
        state.mode = 'template';
        return 0;
    }
    return 0;
}

function executableSource(source: string): string {
    const output = [...source];
    const state: ExecutableSourceState = { escaped: false, mode: 'code' };
    for (let index = 0; index < source.length; index += 1) {
        const character = source[index]!;
        const next = source[index + 1];
        if (state.mode === 'line-comment') {
            maskLineComment(output, index, character, state);
            continue;
        }
        if (state.mode === 'block-comment') {
            index += maskBlockComment(output, index, character, next, state);
            continue;
        }
        if (state.mode !== 'code') {
            maskQuotedCharacter(output, index, character, state);
            continue;
        }
        index += maskCodeCharacter(output, index, character, next, state);
    }
    return output.join('');
}

function balancedBody(source: string, openBrace: number): { body: string; start: number; end: number } | undefined {
    if (openBrace < 0) {
        return undefined;
    }
    let depth = 0;
    for (let index = openBrace; index < source.length; index += 1) {
        if (source[index] === '{') {
            depth += 1;
        } else if (source[index] === '}') {
            depth -= 1;
            if (depth === 0) {
                return { body: source.slice(openBrace + 1, index), start: openBrace + 1, end: index };
            }
        }
    }
    return undefined;
}

export function declaredBody(source: string, declaration: RegExp): string | undefined {
    const executable = executableSource(source);
    const match = declaration.exec(executable);
    if (match === null) {
        return undefined;
    }
    return balancedBody(executable, executable.indexOf('{', match.index + match[0].length - 1))?.body;
}

function topLevelExecutableCall(body: string, call: RegExp): boolean {
    const match = call.exec(body);
    if (match === null || /\breturn\b/u.test(body.slice(0, match.index))) {
        return false;
    }
    let depth = 0;
    for (const character of body.slice(0, match.index)) {
        if (character === '{') {
            depth += 1;
        } else if (character === '}') {
            depth -= 1;
        }
    }
    return depth === 0;
}

export function hasGrandBouleConstructorText(path: string, source: string): boolean {
    if (path.endsWith('_bg.wasm.d.ts')) {
        return /\bexport\s+const\s+grandbouleinstance_new\s*:\s*\(\s*a\s*:\s*number\s*,\s*b\s*:\s*number\s*\)\s*=>\s*number\s*;/u.test(
            executableSource(source)
        );
    }
    const classBody = declaredBody(source, /\bexport\s+class\s+GrandBouleInstance\s*\{/u);
    if (classBody === undefined) {
        return false;
    }
    if (path.endsWith('.d.ts')) {
        return /\bconstructor\s*\(\s*sample_rate\s*:\s*number\s*,\s*voice_count\s*:\s*number\s*\)\s*;/u.test(classBody);
    }
    if (path.endsWith('.js')) {
        const constructor = declaredBody(classBody, /\bconstructor\s*\(\s*sample_rate\s*,\s*voice_count\s*\)\s*\{/u);
        return (
            constructor !== undefined &&
            topLevelExecutableCall(
                constructor,
                /\bwasm\s*\.\s*grandbouleinstance_new\s*\(\s*sample_rate\s*,\s*voice_count\s*\)/u
            )
        );
    }
    return false;
}
