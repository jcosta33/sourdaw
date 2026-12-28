import { matchesGlob } from 'node:path';

/**
 * The source targets of every full lint pass. Oxlint, its public plugins and the quality pass cover
 * these roots; ESLint owns the narrower set of files its project configuration typechecks.
 */
export const FULL_OXLINT_TARGETS = ['src', 'scripts', 'electron', 'tests/e2e', 'server'] as const;

export const FULL_ESLINT_PASS_TARGETS = {
    general: [
        'src/**/*.{ts,tsx}',
        'scripts/**/*.ts',
        'electron/**/*.ts',
        'scripts/lint/releasingTypeScriptParser.mjs',
        'scripts/lint/reportPeakHeap.mjs',
        'scripts/lint/sourdaw.mjs',
    ],
    e2eServer: ['tests/e2e/**/*.ts', 'server/**/*.ts'],
} as const;

export const FULL_ESLINT_TARGETS: readonly string[] = [
    ...FULL_ESLINT_PASS_TARGETS.general,
    ...FULL_ESLINT_PASS_TARGETS.e2eServer,
];

const LINTED_SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/u;

/** Option that restricts a focused ESLint pass to files the full ESLint passes cover. */
export const FILTER_ESLINT_TARGETS_FLAG = '--filter-eslint-targets';

/** Whether a repository-relative path matches a full ESLint pass target. */
export function isEslintSourcePath(repoPath: string): boolean {
    return FULL_ESLINT_TARGETS.some((pattern) => matchesGlob(repoPath, pattern));
}

/** Whether a repository-relative path lies under an Oxlint root with a linted source extension. */
export function isLintSourcePath(repoPath: string): boolean {
    return LINTED_SOURCE_FILE.test(repoPath) && FULL_OXLINT_TARGETS.some((target) => repoPath.startsWith(`${target}/`));
}
