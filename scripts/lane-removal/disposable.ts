import { CREDENTIAL_GLOBS, credentialShaped } from '../laneOperationProbe.ts';

import type { ShellRunner } from './contracts.ts';

/**
 * Regenerable output rooted at a specific worktree path rather than named anywhere in the tree —
 * `release/` itself, and files like `release/desktop-runtime-material.json`, are tracked and must
 * not match on a bare prefix of `release/desktop`. `.agents/guard-storage-fixtures` is scratch
 * written by the guard storage specs; the legacy `.agents/guard-storage` is deliberately not listed.
 */
const DISPOSABLE_ROOT_PATHS = ['electron/out', 'release/desktop', '.agents/guard-storage-fixtures'];

function underDisposableRootPath(rawPath: string): boolean {
    return DISPOSABLE_ROOT_PATHS.some((root) => rawPath === root || rawPath.startsWith(`${root}/`));
}

/**
 * Operational agent state under `.agents/` must survive removal and pruning: review bundles,
 * guard storage, lane strands and their siblings hold receipts, evidence and recording lineage,
 * and a build-product-named component inside them (`dist/x` in a review bundle) is data, not
 * output. Only the specific `.agents/` forms `disposableIgnored` admits explicitly may pass.
 */
function underProtectedAgentState(rawPath: string): boolean {
    return rawPath === '.agents' || rawPath.startsWith('.agents/');
}

/** Files named like a credential, or under a directory named like one; `node_modules` is skipped. */
const CREDENTIAL_PATHSPECS = [
    ...CREDENTIAL_GLOBS.flatMap((glob) => [`:(glob,icase)**/${glob}`, `:(glob,icase)**/${glob}/**`]),
    ':(exclude,glob)**/node_modules/**',
];

/**
 * The one shared definition of ignored output that is safe to discard: regenerable build and test
 * products, nothing else. Removal refuses a lane carrying ignored data that is not this, and
 * pruning (`lane:prune`) deletes exactly what this admits — the same contract read from both ends.
 * A credential-shaped name is never admitted, even inside a build-product directory.
 *
 * Git reports a wholly ignored directory as one entry, so `listIgnored` adds every ignored file
 * named like a credential beneath one. It deliberately skips `node_modules` subtrees: packages
 * routinely ship `*.pem` and `*.key` fixtures, and refusing them would strand almost every lane, so
 * a credential placed inside `node_modules` is not protected.
 */
export function disposableIgnored(path: string): boolean {
    // Git's `-z` pathname output is verbatim. Its slash separators define path components; a
    // backslash in an ignored path is part of a component and must not create a disposable match.
    const rawPath = path;
    if (credentialShaped(rawPath)) {
        return false;
    }
    // The explicit `.agents/` admissions run first: everything else under `.agents/` is protected
    // agent state the component regex below must never reach (#5560).
    if (
        rawPath === '.DS_Store' ||
        rawPath.endsWith('/.DS_Store') ||
        /^\.agents\/ui-scripts\/[^/]+\.png$/.test(rawPath) ||
        underDisposableRootPath(rawPath)
    ) {
        return true;
    }
    if (underProtectedAgentState(rawPath)) {
        return false;
    }
    return (
        /(?:^|\/)(?:node_modules|dist|coverage|target|playwright-report|test-results)(?:\/|$)/.test(rawPath) ||
        /^crates\/sourdaw-native\/[^/]+\.node$/.test(rawPath) ||
        /^crates\/sourdaw-native\/sourdaw-plugin-scan-helper(?:\.exe)?$/.test(rawPath)
    );
}

function ignoredListing(path: string, shell: Pick<ShellRunner, 'capture'>, args: string[]): string[] {
    return shell
        .capture('git', ['-C', path, 'ls-files', '--others', '--ignored', '--exclude-standard', ...args], {
            preserveStdout: true,
        })
        .split('\0')
        .filter((candidate) => candidate !== '');
}

/**
 * Ignored paths as removal and pruning judge them. `-z` is the byte-faithful form: no quoting, so an
 * unusual path can never be misread. `--directory` keeps a wholly ignored build tree to one entry;
 * the second listing names the credential-shaped files that one entry would otherwise hide.
 */
export function listIgnored(path: string, shell: Pick<ShellRunner, 'capture'>): string[] {
    const entries = ignoredListing(path, shell, ['--directory', '-z']);
    const credentials = ignoredListing(path, shell, ['-z', '--', ...CREDENTIAL_PATHSPECS]);
    return [...new Set([...entries, ...credentials])];
}
