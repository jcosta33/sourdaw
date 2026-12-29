import { execFileSync } from 'node:child_process';

import { parse } from '@typescript-eslint/parser';

import { readSizeTrees } from './prSizeMeasurement.ts';

export function countJavaScriptSourceLines(path: string, source: string): number {
    let ast: ReturnType<typeof parse>;
    try {
        ast = parse(source, { filePath: path, comment: true, range: true });
    } catch (error) {
        throw new Error(
            `Cannot parse source ${JSON.stringify(path)}: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error }
        );
    }
    if (ast.comments === undefined) {
        throw new Error(`Parser did not return comments for ${JSON.stringify(path)}.`);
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
): 'over-limit' | 'warn' | 'pass' {
    if (after > Math.max(limits.hard, previous ?? 0)) {
        return 'over-limit';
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
    if (/\.[jt]sx$/iu.test(path)) {
        return PRODUCTION_LIMITS.react;
    }
    if (path.startsWith('scripts/') && /\.(?:[cm]?[jt]s)$/iu.test(path)) {
        return PRODUCTION_LIMITS.script;
    }
    if (/\.(?:[cm]?ts)$/iu.test(path)) {
        return PRODUCTION_LIMITS.typescript;
    }
    return undefined;
}

export function readAdvisoryGit(root: string, args: string[]): Buffer {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/iu.test(name)));
    return execFileSync('git', args, {
        cwd: root,
        env: {
            ...env,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_NO_REPLACE_OBJECTS: '1',
            GIT_NO_LAZY_FETCH: '1',
            GIT_TERMINAL_PROMPT: '0',
        },
        maxBuffer: 128 * 1024 * 1024,
    });
}

export function reportProductionFileSizeGrowth(root: string, base: string, head: string): string[] {
    const trees = readSizeTrees(base, head, root);
    const previous = new Map(trees.base.entries.map((entry) => [entry.path, entry]));
    const readSource = (path: string, oid: string): string => {
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid)) {
            throw new Error(`Invalid blob ID for ${JSON.stringify(path)}.`);
        }
        try {
            const bytes = readAdvisoryGit(root, ['cat-file', 'blob', oid]);
            return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch (error) {
            throw new Error(
                `Cannot read source ${JSON.stringify(path)}: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error }
            );
        }
    };
    const findings = [`Production file size advisory (JS/TS source): base ${base}; candidate ${head}`];
    for (const entry of trees.candidate.entries) {
        const old = previous.get(entry.path);
        if (
            entry.category !== 'production' ||
            entry.generated ||
            (old?.mode === entry.mode && old.oid === entry.oid)
        ) {
            continue;
        }
        const label = JSON.stringify(entry.path);
        const limits = productionFileLimits(entry.path);
        if (!entry.source || !limits) {
            findings.push(`unmeasured ${label}: unsupported production source`);
            continue;
        }
        const after = countJavaScriptSourceLines(entry.path, readSource(entry.path, entry.oid));
        let before: number | undefined;
        if (old?.category === 'production' && old.source && !old.generated && productionFileLimits(old.path)) {
            before = countJavaScriptSourceLines(old.path, readSource(old.path, old.oid));
        }
        const result = evaluateFileGrowth(after, before, limits);
        if (result === 'over-limit') {
            findings.push(
                `growth advice ${label}: ${after} source lines; size limit ${limits.hard}; previous ${before ?? 'absent'}`
            );
        } else if (result === 'warn') {
            findings.push(
                `warning ${label}: ${after} source lines; warning limit ${limits.warning}; previous ${before ?? 'absent'}`
            );
        }
    }
    return findings;
}
