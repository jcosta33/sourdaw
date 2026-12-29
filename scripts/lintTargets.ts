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
