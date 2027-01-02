import { CREDENTIAL_GLOBS, credentialShaped } from '../laneOperationProbe.ts';

type IgnoredListingShell = {
    capture: (command: string, args: string[], options?: { preserveStdout?: true }) => string;
};

const DISPOSABLE_ROOT_PATHS = ['electron/out', 'release/desktop', '.agents/guard-storage-fixtures'];

function underDisposableRootPath(rawPath: string): boolean {
    return DISPOSABLE_ROOT_PATHS.some((root) => rawPath === root || rawPath.startsWith(`${root}/`));
}

/**
 * Operational agent state must survive removal and pruning: its receipts, evidence and recording
 * lineage are data, not output, even when a component inside it is named like a build product.
 * Only the specific forms `disposableIgnored` admits explicitly may pass.
 */
function underProtectedAgentState(rawPath: string): boolean {
    return rawPath === '.agents' || rawPath.startsWith('.agents/');
}

const CREDENTIAL_PATHSPECS = [
    ...CREDENTIAL_GLOBS.flatMap((glob) => [`:(glob,icase)**/${glob}`, `:(glob,icase)**/${glob}/**`]),
    ':(exclude,glob)**/node_modules/**',
];

/**
 * The shared definition of ignored output safe to discard: regenerable build, test, dependency and
 * native output, plus local test and probe scratch and OS metadata. Removal refuses a lane carrying
 * any other ignored data; pruning deletes only what this admits, never a directory holding an entry
 * it refuses. A credential-shaped path is never admitted directly, even inside a build-product
 * directory.
 *
 * Git reports a wholly ignored directory as one entry, so `listIgnored` separately lists ignored
 * credential-shaped files that such an entry would otherwise hide. Dependency directories are
 * skipped when listing credentials because packages routinely ship credential-shaped files and
 * refusing them would strand almost every lane; a credential inside one can be disposed with that
 * directory.
 */
export function disposableIgnored(path: string): boolean {
    // Git's `-z` pathname output is verbatim. Its slash separators define path components; a
    // backslash in an ignored path is part of a component and must not create a disposable match.
    const rawPath = path;
    if (credentialShaped(rawPath)) {
        return false;
    }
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

function ignoredListing(path: string, shell: IgnoredListingShell, args: string[]): string[] {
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
export function listIgnored(path: string, shell: IgnoredListingShell): string[] {
    const entries = ignoredListing(path, shell, ['--directory', '-z']);
    const credentials = ignoredListing(path, shell, ['-z', '--', ...CREDENTIAL_PATHSPECS]);
    return [...new Set([...entries, ...credentials])];
}
