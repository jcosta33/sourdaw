import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import { canonicalDestination } from './customLanePath.ts';
import { fail } from './prContract.ts';

type GitCapture = { capture: (command: string, args: string[]) => string };

const OPERATION_MARKERS = [
    ['index update', 'index.lock'],
    ['merge', 'MERGE_HEAD'],
    ['rebase', 'rebase-merge'],
    ['rebase', 'rebase-apply'],
    ['cherry-pick', 'CHERRY_PICK_HEAD'],
    ['revert', 'REVERT_HEAD'],
    ['bisect', 'BISECT_LOG'],
] as const;

export function folderIsAbsent(path: string): boolean {
    return lstatSync(path, { throwIfNoEntry: false }) === undefined;
}

/** The per-worktree administration directory survives its folder, so an absent lane is found by the `gitdir` file it records. */
function administrationDirectory(path: string, shell: GitCapture, primaryRoot: string): string {
    const common = shell.capture('git', ['-C', primaryRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
    const registry = join(common, 'worktrees');
    const dotGit = join(canonicalDestination(path), '.git');
    const matches = (existsSync(registry) ? readdirSync(registry) : [])
        .map((entry) => join(registry, entry))
        .filter((directory) => {
            const recorded = join(directory, 'gitdir');
            return (
                existsSync(recorded) &&
                canonicalDestination(resolve(directory, readFileSync(recorded, 'utf8').trim())) === dotGit
            );
        });
    const [match] = matches;
    if (matches.length !== 1 || match === undefined) {
        fail(`cannot locate the administration directory of the absent worktree ${path}`);
    }
    return match;
}

function operationMarkerPath(path: string, marker: string, shell: GitCapture, primaryRoot: string): string {
    if (folderIsAbsent(path)) {
        const gitDirectory = administrationDirectory(path, shell, primaryRoot);
        return shell.capture('git', ['--git-dir', gitDirectory, 'rev-parse', '--git-path', marker]);
    }
    const markerPath = shell.capture('git', ['-C', path, 'rev-parse', '--git-path', marker]);
    return isAbsolute(markerPath) ? markerPath : resolve(path, markerPath);
}

export function runningOperation(path: string, shell: GitCapture, primaryRoot: string): string | undefined {
    return OPERATION_MARKERS.find(([, marker]) =>
        existsSync(resolve(primaryRoot, operationMarkerPath(path, marker, shell, primaryRoot)))
    )?.[0];
}
