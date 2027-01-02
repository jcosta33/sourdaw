import { constants, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { canonicalDestination, isCustomLaneId } from './customLanePath.ts';
import { containsPath, fail } from './prContract.ts';

type GitCapture = { capture: (command: string, args: string[]) => string };

const OPERATION_MARKERS = [
    ['index update', 'index.lock'],
    ['merge', 'MERGE_HEAD'],
    ['rebase', 'rebase-merge'],
    ['rebase', 'rebase-apply'],
    ['cherry-pick', 'CHERRY_PICK_HEAD'],
    ['revert', 'REVERT_HEAD'],
    ['bisect', 'BISECT_LOG'],
    ['bisect', 'BISECT_START'],
] as const;

/**
 * The lane's own state forbids removal: a cadence recheck, never evidence that inspection itself is
 * unavailable. Plain errors stay inspection failures, so callers classify by kind, not by message.
 */
export class LaneSafetyRefusal extends Error {}

/**
 * Credential file-name globs: shared between git pathspecs and failed-removal ownership hashing.
 */
export const CREDENTIAL_GLOBS = [
    '.env',
    '.env.*',
    '*.pem',
    '*.key',
    '*.p12',
    '*.pfx',
    '*.keystore',
    '*.jks',
    'id_rsa*',
    'id_ed25519*',
    'id_ecdsa*',
    '.npmrc',
    '.netrc',
    '.pgpass',
    'credentials*',
];

function globPattern(glob: string): string {
    return glob
        .split('*')
        .map((literal) => literal.replaceAll(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*');
}

const CREDENTIAL_NAME = new RegExp(`^(?:${CREDENTIAL_GLOBS.map(globPattern).join('|')})$`, 'i');

/** A credential is never regenerable output, whatever build-product directory it sits under. */
export function credentialShaped(rawPath: string): boolean {
    return rawPath.split('/').some((component) => CREDENTIAL_NAME.test(component));
}

export function folderIsAbsent(path: string): boolean {
    return lstatSync(path, { throwIfNoEntry: false }) === undefined;
}

function isPathLookupError(error: unknown): boolean {
    return (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ELOOP')
    );
}

export function isCanonicalDirectory(path: string): boolean {
    if (path.includes('\0')) {
        return false;
    }
    try {
        const entry = lstatSync(path, { throwIfNoEntry: false });
        return entry !== undefined && entry.isDirectory() && !entry.isSymbolicLink() && realpathSync(path) === path;
    } catch (error) {
        if (isPathLookupError(error)) {
            return false;
        }
        throw error;
    }
}

export function safeCanonicalDestination(path: string): string | undefined {
    if (path.includes('\0')) {
        return undefined;
    }
    try {
        return canonicalDestination(path);
    } catch (error) {
        if (isPathLookupError(error)) {
            return undefined;
        }
        throw error;
    }
}

export function isCanonicalOrAbsentPath(path: string): boolean {
    if (path.includes('\0')) {
        return false;
    }
    try {
        const entry = lstatSync(path, { throwIfNoEntry: false });
        if (entry === undefined) {
            return safeCanonicalDestination(path) === path;
        }
        return isCanonicalDirectory(path);
    } catch (error) {
        if (isPathLookupError(error)) {
            return false;
        }
        throw error;
    }
}

function readRegularTextFile(path: string): string | undefined {
    if (path.includes('\0')) {
        return undefined;
    }
    try {
        const info = lstatSync(path, { throwIfNoEntry: false });
        if (info === undefined || !info.isFile() || info.isSymbolicLink() || info.size > 16_384) {
            return undefined;
        }
        return readFileSync(path, {
            encoding: 'utf8',
            flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        }).replace(/\r?\n$/, '');
    } catch (error) {
        if (isPathLookupError(error) || (error instanceof Error && 'code' in error && error.code === 'EISDIR')) {
            return undefined;
        }
        throw error;
    }
}

/** Rejects present paths that are not genuine linked worktrees (or standalone repos when explicitly allowed). */
export function worktreeCheckoutViolation(
    path: string,
    shell: GitCapture,
    primaryRoot: string,
    allowStandaloneGitDir: boolean
): string | undefined {
    if (!isCanonicalDirectory(path)) {
        return 'worktree path is not a canonical regular directory';
    }
    const dotGitPath = join(path, '.git');
    const dotGit = lstatSync(dotGitPath, { throwIfNoEntry: false });
    if (dotGit === undefined) {
        return 'worktree folder is missing .git';
    }
    if (dotGit.isSymbolicLink()) {
        return 'worktree .git must not be a symlink';
    }
    if (dotGit.isDirectory()) {
        return allowStandaloneGitDir ? undefined : 'worktree .git is not a linked worktree file';
    }
    if (!dotGit.isFile()) {
        return 'worktree .git is not a regular file';
    }
    const content = readRegularTextFile(dotGitPath);
    if (content === undefined || content.includes('\0') || !content.startsWith('gitdir: ')) {
        return 'worktree .git has invalid gitfile format';
    }
    const gitdir = resolve(path, content.slice('gitdir: '.length));
    const common = realpathSync(
        shell.capture('git', ['-C', primaryRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
    );
    const registry = join(common, 'worktrees');
    if (!isCanonicalDirectory(registry) || dirname(gitdir) !== registry || !isCanonicalDirectory(gitdir)) {
        return 'worktree .git does not point to a registered administration directory';
    }
    const backlink = readRegularTextFile(join(gitdir, 'gitdir'));
    if (
        backlink === undefined ||
        backlink.includes('\0') ||
        safeCanonicalDestination(resolve(gitdir, backlink)) !== dotGitPath
    ) {
        return 'worktree .git does not point to a registered administration directory';
    }
    return undefined;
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

export function isValidDirectoryStat(value: unknown): value is DirectoryStat {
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
        id.path === '' ||
        typeof id.head !== 'string' ||
        id.head === '' ||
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
        isAbsolute((admin as Record<string, unknown>).path as string) &&
        isValidDirectoryStat((admin as Record<string, unknown>).directory)
    );
}

export function sameDirectoryStat(left: DirectoryStat, right: DirectoryStat): boolean {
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
    const entries = isCanonicalDirectory(registry) ? readdirSync(registry) : [];
    const matches = entries
        .map((entry) => join(registry, entry))
        .filter((directory) => {
            if (!isCanonicalDirectory(directory)) {
                return false;
            }
            const recordedText = readRegularTextFile(join(directory, 'gitdir'));
            if (recordedText === undefined || recordedText.includes('\0')) {
                return false;
            }
            return safeCanonicalDestination(resolve(directory, recordedText)) === dotGit;
        });
    const [match] = matches;
    if (matches.length !== 1 || match === undefined) {
        fail(`cannot locate the administration directory of the absent worktree ${path}`);
    }
    return match;
}

export function absentLaneIndexIsDirty(path: string, head: string, shell: GitCapture, primaryRoot: string): boolean {
    const administration = administrationDirectory(path, shell, primaryRoot);
    const indexPath = join(administration, 'index');
    const gitOptions = ['--no-optional-locks', '--no-replace-objects', '--git-dir', administration];
    const resolvedIndex = shell.capture('git', [
        ...gitOptions,
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        'index',
    ]);
    if (resolvedIndex !== indexPath) {
        throw new LaneSafetyRefusal(
            'cannot prove retained index is clean: Git index path differs; preserve registration'
        );
    }
    const before = lstatSync(indexPath, { throwIfNoEntry: false });
    if (before === undefined || !before.isFile() || before.isSymbolicLink() || before.size === 0) {
        throw new LaneSafetyRefusal(
            'cannot prove retained index is clean: index is missing or invalid; preserve registration'
        );
    }

    const changes = shell.capture('git', [
        ...gitOptions,
        'diff',
        '--cached',
        '--name-only',
        '-z',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        '--no-relative',
        '--ignore-submodules=none',
        head,
        '--',
    ]);
    const after = lstatSync(indexPath, { throwIfNoEntry: false });
    if (
        after === undefined ||
        !after.isFile() ||
        after.isSymbolicLink() ||
        !sameDirectoryStat(before, after) ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs
    ) {
        throw new LaneSafetyRefusal(
            'cannot prove retained index is clean: index changed during inspection; preserve registration'
        );
    }
    return changes !== '';
}

function operationMarkerPath(path: string, marker: string, shell: GitCapture, primaryRoot: string): string {
    if (folderIsAbsent(path)) {
        const gitDirectory = administrationDirectory(path, shell, primaryRoot);
        return shell.capture('git', ['--git-dir', gitDirectory, 'rev-parse', '--git-path', marker]);
    }
    const markerPath = shell.capture('git', ['-C', path, 'rev-parse', '--git-path', marker]);
    return isAbsolute(markerPath) ? markerPath : resolve(path, markerPath);
}

export function isExpectedReviewLaneName(name: string): boolean {
    return /^(?:review(?:[-_].*)?|.*[-_]review)$/i.test(name);
}

/**
 * Strict lexical containment against an already-canonical primary root. Never resolves symlinks on
 * `.agents/review-worktrees` or `.agents/worktrees`, so a symlinked root cannot expand deletion authority.
 */
export function isCanonicalReviewLanePath(canonicalTarget: string, canonicalRoot: string): boolean {
    const legacyRoot = join(canonicalRoot, '.agents', 'review-worktrees');
    if (canonicalTarget !== legacyRoot && containsPath(legacyRoot, canonicalTarget)) {
        const segments = relative(legacyRoot, canonicalTarget).split(sep).filter(Boolean);
        return segments.length === 1;
    }
    const agentWorktreesRoot = join(canonicalRoot, '.agents', 'worktrees');
    if (canonicalTarget === agentWorktreesRoot || !containsPath(agentWorktreesRoot, canonicalTarget)) {
        return false;
    }
    const segments = relative(agentWorktreesRoot, canonicalTarget).split(sep).filter(Boolean);
    if (segments.length === 1) {
        return isExpectedReviewLaneName(segments[0]!);
    }
    return segments.length === 2 && segments[0]?.toLowerCase() === 'review';
}

export function runningOperation(path: string, shell: GitCapture, primaryRoot: string): string | undefined {
    return OPERATION_MARKERS.find(([, marker]) =>
        existsSync(resolve(primaryRoot, operationMarkerPath(path, marker, shell, primaryRoot)))
    )?.[0];
}

export function laneIdentity(
    lane: { path: string; head: string; branch?: string; detached: boolean },
    customLaneId?: string,
    locateAdministration?: (path: string) => string
): LaneIdentity {
    const entry = lstatSync(lane.path, { throwIfNoEntry: false });
    if (entry !== undefined) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || realpathSync(lane.path) !== lane.path) {
            throw new LaneSafetyRefusal('worktree path is not a canonical regular directory');
        }
        return {
            path: lane.path,
            head: lane.head,
            branch: lane.branch,
            detached: lane.detached,
            customLaneId,
            directory: { dev: entry.dev, ino: entry.ino, birthtimeMs: entry.birthtimeMs },
        };
    }
    if (locateAdministration === undefined) {
        fail(`cannot identify absent worktree without administration directory lookup: ${lane.path}`);
    }
    const adminPath = locateAdministration(lane.path);
    const adminEntry = lstatSync(adminPath, { throwIfNoEntry: false });
    if (
        adminEntry === undefined ||
        !adminEntry.isDirectory() ||
        adminEntry.isSymbolicLink() ||
        realpathSync(adminPath) !== adminPath
    ) {
        throw new LaneSafetyRefusal('worktree administration directory is not canonical');
    }
    return {
        path: lane.path,
        head: lane.head,
        branch: lane.branch,
        detached: lane.detached,
        customLaneId,
        administration: {
            path: adminPath,
            directory: { dev: adminEntry.dev, ino: adminEntry.ino, birthtimeMs: adminEntry.birthtimeMs },
        },
    };
}

