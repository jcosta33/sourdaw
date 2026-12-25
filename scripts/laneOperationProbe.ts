import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import { canonicalDestination, isCustomLaneId } from './customLanePath.ts';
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

export function isCanonicalDirectory(path: string): boolean {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    return entry !== undefined && entry.isDirectory() && !entry.isSymbolicLink() && realpathSync(path) === path;
}

export type DirectoryStat = { dev: number; ino: number; birthtimeMs: number };

export type AbsentLaneAdministration = {
    path: string;
    directory: DirectoryStat;
};

export type LaneIdentity = {
    path: string;
    head: string;
    branch?: string;
    detached: boolean;
    customLaneId?: string;
} & (
    | { directory: DirectoryStat; administration?: undefined }
    | { directory?: undefined; administration: AbsentLaneAdministration }
);

function isValidDirectoryStat(value: unknown): value is DirectoryStat {
    if (value === null || typeof value !== 'object') {
        return false;
    }
    const stat = value as Record<string, unknown>;
    return [stat.dev, stat.ino, stat.birthtimeMs].every(
        (field) => typeof field === 'number' && Number.isFinite(field) && field >= 0
    );
}

export function isValidLaneIdentity(value: unknown): value is LaneIdentity {
    if (value === null || typeof value !== 'object') {
        return false;
    }
    const id = value as Record<string, unknown>;
    if (
        typeof id.path !== 'string' ||
        typeof id.head !== 'string' ||
        (id.branch !== undefined && typeof id.branch !== 'string') ||
        typeof id.detached !== 'boolean' ||
        (id.customLaneId !== undefined && !isCustomLaneId(id.customLaneId))
    ) {
        return false;
    }
    const hasDir = id.directory !== undefined;
    const hasAdmin = id.administration !== undefined;
    if (hasDir === hasAdmin) {
        return false;
    }
    if (hasDir) {
        return isValidDirectoryStat(id.directory);
    }
    const admin = id.administration;
    return (
        admin !== null &&
        typeof admin === 'object' &&
        typeof (admin as Record<string, unknown>).path === 'string' &&
        (admin as Record<string, unknown>).path !== '' &&
        isValidDirectoryStat((admin as Record<string, unknown>).directory)
    );
}

function sameDirectoryStat(left: DirectoryStat, right: DirectoryStat): boolean {
    return left.dev === right.dev && left.ino === right.ino && left.birthtimeMs === right.birthtimeMs;
}

export function sameLaneIdentity(expected: LaneIdentity, actual: LaneIdentity): boolean {
    if (
        expected.path !== actual.path ||
        expected.head !== actual.head ||
        expected.branch !== actual.branch ||
        expected.detached !== actual.detached ||
        expected.customLaneId !== actual.customLaneId
    ) {
        return false;
    }
    if (expected.directory !== undefined && actual.directory !== undefined) {
        return sameDirectoryStat(expected.directory, actual.directory);
    }
    if (expected.administration !== undefined && actual.administration !== undefined) {
        return (
            expected.administration.path === actual.administration.path &&
            sameDirectoryStat(expected.administration.directory, actual.administration.directory)
        );
    }
    return false;
}

/** The per-worktree administration directory survives its folder, so an absent lane is found by the `gitdir` file it records. */
export function administrationDirectory(path: string, shell: GitCapture, primaryRoot: string): string {
    const common = realpathSync(
        shell.capture('git', ['-C', primaryRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
    );
    const registry = join(common, 'worktrees');
    const dotGit = join(canonicalDestination(path), '.git');
    const matches = (existsSync(registry) ? readdirSync(registry) : [])
        .map((entry) => join(registry, entry))
        .filter((directory) => {
            const directoryStat = lstatSync(directory, { throwIfNoEntry: false });
            if (directoryStat?.isDirectory() !== true || directoryStat.isSymbolicLink()) {
                return false;
            }
            const recorded = join(directory, 'gitdir');
            const recordedStat = lstatSync(recorded, { throwIfNoEntry: false });
            if (recordedStat?.isFile() !== true || recordedStat.isSymbolicLink()) {
                return false;
            }
            return canonicalDestination(resolve(directory, readFileSync(recorded, 'utf8').trim())) === dotGit;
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
