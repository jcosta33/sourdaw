import { execFileSync } from 'node:child_process';

import { parse } from '@typescript-eslint/parser';

import { cargoWorkspaceMemberManifestPaths } from './dependencyLicenseInputProjection.ts';
import { readSizeTrees } from './prSizeMeasurement.ts';
import { countRustSourceLines } from './rustSourceLineCount.ts';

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
    let cursor = 0;
    let withoutComments = '';

    for (const comment of ast.comments) {
        const [start, end] = comment.range;
        withoutComments += source.slice(cursor, start);
        withoutComments += source.slice(start, end).replaceAll(/[^\r\n\u2028\u2029]/g, ' ');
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

type FileLimits = { warning: number; hard: number };
type FilePolicy = { language: 'javascript' | 'rust'; limits: FileLimits };
type Workspace = { members: ReadonlySet<string>; manifests: ReadonlySet<string> };
type SizeEntry = ReturnType<typeof readSizeTrees>['candidate']['entries'][number];

const TEST_LIMITS = { warning: 500, hard: 700 };
const RUST_LIMITS = { warning: 400, hard: 600 };

function isMemberSource(path: string, workspace: Workspace): boolean {
    let directory = path;
    while (directory.includes('/')) {
        directory = directory.slice(0, directory.lastIndexOf('/'));
        const manifest = `${directory}/Cargo.toml`;
        if (workspace.manifests.has(manifest)) {
            return workspace.members.has(manifest);
        }
    }
    return workspace.members.has('Cargo.toml');
}

function isAdvisoryTestSource(entry: SizeEntry): boolean {
    if (!/\.(?:[cm]?[jt]sx?)$/iu.test(entry.path)) {
        return false;
    }
    if (entry.category === 'test') {
        return true;
    }
    if (entry.category !== 'production') {
        return false;
    }
    const testingSupport = /^(?:src\/(?:[^/]+\/)*testing\/|src\/setupTests\.ts$)/u.test(entry.path);
    return testingSupport || /\.mock\.[cm]?[jt]sx?$/iu.test(entry.path);
}

function filePolicy(entry: SizeEntry, workspace: Workspace): FilePolicy | undefined {
    if (!entry.source || entry.generated) {
        return undefined;
    }

    if (entry.path.endsWith('.rs') && isMemberSource(entry.path, workspace)) {
        return { language: 'rust', limits: RUST_LIMITS };
    }

    if (isAdvisoryTestSource(entry)) {
        return { language: 'javascript', limits: TEST_LIMITS };
    }

    if (entry.category === 'production') {
        const limits = productionFileLimits(entry.path);
        if (limits) {
            return { language: 'javascript', limits };
        }
    }
    return undefined;
}

function samePolicy(first: FilePolicy | undefined, second: FilePolicy | undefined): boolean {
    return first?.language === second?.language && first?.limits === second?.limits;
}

function countSource(policy: FilePolicy, path: string, source: string): number {
    if (policy.language === 'rust') {
        return countRustSourceLines(path, source);
    }
    return countJavaScriptSourceLines(path, source);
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

function isRelativeManifest(path: string): boolean {
    if (path.includes('\\') || /^[A-Za-z]:/u.test(path)) {
        return false;
    }
    const components = path.split('/');
    const validComponents = components.every((part) => part !== '' && part !== '.' && part !== '..');
    return components.at(-1) === 'Cargo.toml' && validComponents;
}

function readWorkspace(entries: readonly SizeEntry[], readSource: (path: string, oid: string) => string): Workspace {
    const manifest = entries.find((entry) => entry.path === 'Cargo.toml');
    if (!manifest || !/^100(?:644|755)$/u.test(manifest.mode)) {
        throw new Error('Cannot measure Rust sources without a regular root Cargo.toml.');
    }

    const paths = cargoWorkspaceMemberManifestPaths(readSource(manifest.path, manifest.oid), manifest.path);
    const manifestEntries = entries.filter(({ path }) => path === 'Cargo.toml' || path.endsWith('/Cargo.toml'));
    const manifests = new Set(manifestEntries.map((entry) => entry.path));
    const regular = new Set(
        manifestEntries.filter((entry) => /^100(?:644|755)$/u.test(entry.mode)).map((entry) => entry.path)
    );
    const members = new Set(paths.filter((path) => isRelativeManifest(path) && regular.has(path)));
    return { members, manifests };
}

export function reportFileSizeGrowth(root: string, base: string, head: string): string[] {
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
    const baseMembers = readWorkspace(trees.base.entries, readSource);
    const candidateMembers = readWorkspace(trees.candidate.entries, readSource);
    const findings = [`File size advisory (JS/TS and Rust source): base ${base}; candidate ${head}`];
    for (const entry of trees.candidate.entries) {
        const old = previous.get(entry.path);
        if (entry.generated) {
            continue;
        }

        const policy = filePolicy(entry, candidateMembers);
        const previousPolicy = old ? filePolicy(old, baseMembers) : undefined;
        if (old?.mode === entry.mode && old.oid === entry.oid && samePolicy(policy, previousPolicy)) {
            continue;
        }
        if (!policy) {
            if (entry.category === 'production') {
                findings.push(`unmeasured ${JSON.stringify(entry.path)}: unsupported production source`);
            }
            continue;
        }

        const label = JSON.stringify(entry.path);
        const limits = policy.limits;
        const after = countSource(policy, entry.path, readSource(entry.path, entry.oid));
        let before: number | undefined;
        if (old && samePolicy(policy, previousPolicy)) {
            before = countSource(policy, old.path, readSource(old.path, old.oid));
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
