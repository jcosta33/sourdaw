/**
 * Runner collection patterns shared by tooling that classifies test paths. Importing this module
 * has no side effects.
 */

/** Mirrors vitest's default `include` (`**\/*.{test,spec}.?(c|m)[jt]s?(x)`). */
export const specFilePattern = /\.(?:test|spec)\.(?:c|m)?[jt]sx?$/;

/** Mirrors the `**\/*.e2e.spec.*` entry in the config's `exclude`. */
export const e2eSpecPattern = /\.e2e\.spec\./;

/** The `exclude` glob `e2eSpecPattern` mirrors; the one file-level glob the config adds itself. */
export const e2eSpecExcludeGlob = '**/*.e2e.spec.*';

/**
 * The directory prefixes `vite.config.ts` adds to `exclude`, which stop the root Vitest run from
 * collecting a spec there. `**\/*.e2e.spec.*` is `e2eSpecPattern`; the rest are these prefixes.
 * `tests/e2e` is excluded from Vitest because Playwright owns it. Both agent
 * directories (author lanes and review probes) mirror `src/` and must stay excluded.
 */
export const vitestExcludePrefixes: readonly string[] = [
    'dist/',
    'electron/out/',
    '.agents/worktrees/',
    '.agents/review-worktrees/',
    'tests/e2e/',
];

/** Playwright's `testDir` (`playwright.config.ts`): the only directory it runs specs from. */
export const playwrightTestDir = 'tests/e2e';

/** Playwright glob matching ignores case, while its extension filter admits lowercase suffixes only. */
const playwrightSpecFilePattern = new RegExp(specFilePattern.source, 'i');
export const playwrightExtensionPattern = /\.(?:[cm]?[jt]sx?)$/;

/** Playwright's `testIgnore` entry excluding any `__tests__` directory (`playwright.config.ts`). */
export const playwrightTestIgnorePattern = /(?:^|\/)__tests__\//iu;

/** Whether Playwright collects the path (`playwright.config.ts` testDir and testIgnore). */
export function isPlaywrightCollected(path: string): boolean {
    // Match the glob first, then Playwright's separate, case-sensitive extension filter.
    if (!path.startsWith(`${playwrightTestDir}/`)) {
        return false;
    }
    if (playwrightTestIgnorePattern.test(path)) {
        return false;
    }
    return playwrightSpecFilePattern.test(path) && playwrightExtensionPattern.test(path);
}
