/**
 * The source trees every full lint pass covers. The ESLint globs and the oxlint directories must name
 * the same sources; the delivery guard selects changed files from these roots rather than restating
 * the lint engines' target set.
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

/** Whether a changed path lies under a directory the full lint passes cover. */
export function isLintSourcePath(repoPath: string): boolean {
    return LINTED_SOURCE_FILE.test(repoPath) && FULL_OXLINT_TARGETS.some((target) => repoPath.startsWith(`${target}/`));
}
