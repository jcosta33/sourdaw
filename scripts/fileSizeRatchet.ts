import { parse } from '@typescript-eslint/parser';

export function countJavaScriptSourceLines(path: string, source: string): number {
    const ast = parse(source, { filePath: path, comment: true, range: true });
    if (ast.comments === undefined) {
        throw new Error(`Parser did not return comments for ${path}.`);
    }
    let cursor = 0;
    let withoutComments = '';

    for (const comment of ast.comments) {
        const [start, end] = comment.range;
        withoutComments += source.slice(cursor, start);
        withoutComments += source.slice(start, end).replace(/[^\r\n\u2028\u2029]/g, ' ');
        cursor = end;
    }
    withoutComments += source.slice(cursor);

    return withoutComments.split(/\r\n|[\r\n\u2028\u2029]/).filter((line) => line.trim() !== '').length;
}

export function evaluateFileGrowth(
    after: number,
    previous: number | undefined,
    limits: { warning: number; hard: number }
): 'block' | 'warn' | 'pass' {
    if (after > Math.max(limits.hard, previous ?? 0)) {
        return 'block';
    }
    if (after > limits.warning) {
        return 'warn';
    }
    return 'pass';
}

const PRODUCTION_LIMITS = {
    react: { warning: 250, hard: 350 },
    script: { warning: 400, hard: 600 },
    typescript: { warning: 300, hard: 400 },
} as const;

export function productionFileLimits(path: string): { warning: number; hard: number } | undefined {
    if (/\.[jt]sx$/.test(path)) {
        return PRODUCTION_LIMITS.react;
    }
    if (path.startsWith('scripts/') && /\.(?:[cm]?[jt]s)$/.test(path)) {
        return PRODUCTION_LIMITS.script;
    }
    if (/\.(?:[cm]?ts)$/.test(path)) {
        return PRODUCTION_LIMITS.typescript;
    }
    return undefined;
}
