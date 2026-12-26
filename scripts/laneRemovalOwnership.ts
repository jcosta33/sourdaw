import { lstatSync, readdirSync, readlinkSync, realpathSync, rmSync, type Stats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { hasNestedWorktree, isCustomCleanupPath } from './customLanePath.ts';
import { AUTHOR_LOCK_REASON } from './githubAppIdentity.ts';
import {
    credentialShaped,
    folderIsAbsent,
    isCanonicalDirectory,
    isCanonicalReviewLanePath,
    safeCanonicalDestination,
    sameDirectoryStat,
    type DirectoryStat,
    type LaneIdentity,
} from './laneOperationProbe.ts';
import {
    clearOwnershipRecord,
    hashRegularFile,
    hasOwnershipRecord,
    readOwnershipRecord,
    readRegularTextFile,
    refuseOwnership,
    resolveCommonGitDir,
    sanitizeFailureReason,
    sha256,
    writeOwnershipRecord,
    type FailedRemovalOwnershipRecord,
    type OwnershipShell,
    type PreRemovalOwnership,
} from './laneRemovalOwnershipStore.ts';
import { containsPath } from './prContract.ts';

export { sanitizeFailureReason, type FailedRemovalOwnershipRecord, type PreRemovalOwnership };

const ROOT_ENTRY_KEY = '\0root';

export type OwnershipCaptureLane = {
    head: string;
    branch?: string;
    detached: boolean;
    lockReason?: string;
    customLane?: { id: string };
};

export type FailedRemovalOwnershipPort = {
    commonGitDir: () => string;
    capture: (target: string, lane: OwnershipCaptureLane, repository: string) => PreRemovalOwnership | undefined;
    preserve: (preRemoval: PreRemovalOwnership, error: unknown) => FailedRemovalOwnershipRecord | undefined;
    hasPreserved: (target: string) => boolean;
    read: (target: string) => FailedRemovalOwnershipRecord | undefined;
    removeRemainder: (target: string, record: FailedRemovalOwnershipRecord, beforeDelete?: () => void) => void;
    clear: (target: string) => void;
};

type TreeSnapshot = {
    digest: string;
    rootIdentity: string;
    gitfilePresent: boolean;
    entries: Map<string, string>;
};

function registrationIsGone(adminPath: string): boolean {
    if (adminPath.includes('\0')) {
        refuseOwnership('worktree administration path is invalid');
    }
    const stat = lstatSync(adminPath, { throwIfNoEntry: false });
    if (stat === undefined) {
        return true;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(adminPath) !== adminPath) {
        refuseOwnership('worktree administration path is not a canonical directory');
    }
    return folderIsAbsent(join(adminPath, 'gitdir'));
}

function isMetadataFastPath(relPath: string): boolean {
    if (credentialShaped(relPath)) {
        return false;
    }
    if (relPath.startsWith('target/')) {
        return true;
    }
    if (relPath === '.agents' || relPath.startsWith('.agents/')) {
        return false;
    }
    return /(?:^|\/)node_modules\//.test(relPath);
}

function compareStrings(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    return left > right ? 1 : 0;
}

function assertExpectedDirectory(target: string, expected: DirectoryStat): Stats {
    if (!isCanonicalDirectory(target)) {
        refuseOwnership('failed-removal remainder path is not a canonical regular directory');
    }
    const stat = lstatSync(target);
    if (!sameDirectoryStat(stat, expected)) {
        refuseOwnership('failed-removal remainder directory identity changed');
    }
    return stat;
}

function verifyRootGitfile(target: string, gitfileContent: string, gitfilePresent: boolean): void {
    const dotGitPath = join(target, '.git');
    const dotGit = lstatSync(dotGitPath, { throwIfNoEntry: false });
    if (!gitfilePresent) {
        if (dotGit !== undefined) {
            refuseOwnership('failed-removal remainder unexpectedly gained a .git entry');
        }
        return;
    }
    if (dotGit === undefined || !dotGit.isFile() || dotGit.isSymbolicLink()) {
        refuseOwnership('failed-removal remainder .git file was replaced or removed');
    }
    if (readRegularTextFile(dotGitPath) !== gitfileContent) {
        refuseOwnership('failed-removal remainder .git file content changed');
    }
}

function entryToken(entryPath: string, relPath: string, stat: Stats): string {
    if (stat.isSymbolicLink()) {
        return JSON.stringify(['S', relPath, stat.dev, stat.ino, readlinkSync(entryPath)]);
    }
    if (stat.isDirectory()) {
        return JSON.stringify(['D', relPath, stat.dev, stat.ino, stat.birthtimeMs]);
    }
    if (!stat.isFile()) {
        return refuseOwnership(`failed-removal remainder contains an unsupported special file: ${relPath}`);
    }
    if (isMetadataFastPath(relPath)) {
        return JSON.stringify(['M', relPath, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
    }
    return JSON.stringify([
        'F',
        relPath,
        stat.dev,
        stat.ino,
        stat.size,
        stat.mtimeMs,
        hashRegularFile(entryPath, stat),
    ]);
}

function walkRemainder(dirPath: string, relDir: string, entries: Map<string, string>, tokens: string[]): void {
    for (const name of readdirSync(dirPath).sort(compareStrings)) {
        const relPath = relDir === '' ? name : `${relDir}/${name}`;
        if (relPath === '.git') {
            continue;
        }
        if (name === '.git') {
            refuseOwnership(`failed-removal remainder contains a nested .git entry: ${relPath}`);
        }
        const entryPath = join(dirPath, name);
        const stat = lstatSync(entryPath);
        const token = entryToken(entryPath, relPath, stat);
        entries.set(relPath, token);
        tokens.push(token);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
            walkRemainder(entryPath, relPath, entries, tokens);
        }
    }
}

function snapshotRemainderTree(
    target: string,
    directory: DirectoryStat,
    gitfileContent: string,
    gitfilePresent: boolean
): TreeSnapshot {
    const rootStat = assertExpectedDirectory(target, directory);
    verifyRootGitfile(target, gitfileContent, gitfilePresent);
    const rootIdentity = JSON.stringify([target, rootStat.dev, rootStat.ino, rootStat.birthtimeMs]);
    const rootToken = JSON.stringify(['R', target, rootStat.dev, rootStat.ino, rootStat.birthtimeMs, gitfilePresent]);
    const entries = new Map<string, string>([[ROOT_ENTRY_KEY, rootToken]]);
    const tokens = [rootToken];
    walkRemainder(target, '', entries, tokens);
    return { digest: sha256(tokens.join('\0')), rootIdentity, gitfilePresent, entries };
}

function isUnchangedSubset(before: TreeSnapshot, after: TreeSnapshot): boolean {
    if ((!before.gitfilePresent && after.gitfilePresent) || before.rootIdentity !== after.rootIdentity) {
        return false;
    }
    return [...after.entries].every(([key, value]) => key === ROOT_ENTRY_KEY || before.entries.get(key) === value);
}

function isCapturableOwnershipLane(target: string, canonicalPrimaryRoot: string, lane: OwnershipCaptureLane): boolean {
    if (lane.detached) {
        return (
            lane.branch === undefined &&
            lane.customLane === undefined &&
            (lane.lockReason === undefined || lane.lockReason === AUTHOR_LOCK_REASON) &&
            isCanonicalReviewLanePath(target, canonicalPrimaryRoot)
        );
    }
    return lane.lockReason === AUTHOR_LOCK_REASON && lane.branch !== undefined;
}

function captureOwnership(
    commonGitDir: () => string,
    primaryRoot: string,
    target: string,
    lane: OwnershipCaptureLane,
    repository: string
): PreRemovalOwnership | undefined {
    if (folderIsAbsent(target) || !isCanonicalDirectory(target)) {
        return undefined;
    }
    const canonicalPrimaryRoot = realpathSync(primaryRoot);
    if (!isCapturableOwnershipLane(target, canonicalPrimaryRoot, lane)) {
        return undefined;
    }
    const dotGitPath = join(target, '.git');
    const gitfileContent = readRegularTextFile(dotGitPath);
    if (gitfileContent === undefined || gitfileContent.includes('\0') || !gitfileContent.startsWith('gitdir: ')) {
        return undefined;
    }
    const administrationPath = resolve(target, gitfileContent.slice('gitdir: '.length));
    if (
        dirname(administrationPath) !== join(commonGitDir(), 'worktrees') ||
        !isCanonicalDirectory(administrationPath)
    ) {
        return undefined;
    }
    const backlink = readRegularTextFile(join(administrationPath, 'gitdir'));
    if (
        backlink === undefined ||
        backlink.includes('\0') ||
        safeCanonicalDestination(resolve(administrationPath, backlink)) !== dotGitPath
    ) {
        return undefined;
    }
    const stat = lstatSync(target);
    const shared = {
        repository,
        primaryRoot: canonicalPrimaryRoot,
        path: target,
        head: lane.head,
        directory: { dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs },
        administrationPath,
        gitfileContent,
    };
    if (lane.detached) {
        if (lane.lockReason === AUTHOR_LOCK_REASON) {
            return { ...shared, detached: true, lockReason: AUTHOR_LOCK_REASON };
        }
        return { ...shared, detached: true };
    }
    if (lane.branch === undefined) {
        return undefined;
    }
    return {
        ...shared,
        branch: lane.branch,
        detached: false,
        lockReason: AUTHOR_LOCK_REASON,
        customLaneId: lane.customLane?.id,
    };
}

function preserveOwnership(
    commonGitDir: () => string,
    preRemoval: PreRemovalOwnership,
    error: unknown
): FailedRemovalOwnershipRecord | undefined {
    if (folderIsAbsent(preRemoval.path)) {
        return undefined;
    }
    assertExpectedDirectory(preRemoval.path, preRemoval.directory);
    if (!registrationIsGone(preRemoval.administrationPath)) {
        refuseOwnership('worktree registration is still active');
    }
    const gitfilePresent = lstatSync(join(preRemoval.path, '.git'), { throwIfNoEntry: false }) !== undefined;
    const snapshot = snapshotRemainderTree(
        preRemoval.path,
        preRemoval.directory,
        preRemoval.gitfileContent,
        gitfilePresent
    );
    const record: FailedRemovalOwnershipRecord = {
        ...preRemoval,
        version: 1,
        gitfilePresent,
        remainderDigest: snapshot.digest,
        recordedAt: new Date().toISOString(),
        failureReason: sanitizeFailureReason(error),
    };
    writeOwnershipRecord(commonGitDir(), preRemoval.path, record);
    return record;
}

function recordPartialRemainder(
    commonGitDir: () => string,
    target: string,
    record: FailedRemovalOwnershipRecord,
    before: TreeSnapshot,
    error: unknown
): void {
    if (
        folderIsAbsent(target) ||
        !isCanonicalDirectory(target) ||
        !sameDirectoryStat(lstatSync(target), record.directory)
    ) {
        return;
    }
    const afterGitfilePresent = lstatSync(join(target, '.git'), { throwIfNoEntry: false }) !== undefined;
    const after = snapshotRemainderTree(target, record.directory, record.gitfileContent, afterGitfilePresent);
    if (!isUnchangedSubset(before, after)) {
        return;
    }
    writeOwnershipRecord(commonGitDir(), target, {
        ...record,
        gitfilePresent: after.gitfilePresent,
        remainderDigest: after.digest,
        recordedAt: new Date().toISOString(),
        failureReason: sanitizeFailureReason(error),
    });
}

function removeOwnedRemainder(
    commonGitDir: () => string,
    target: string,
    record: FailedRemovalOwnershipRecord,
    beforeDelete?: () => void
): void {
    assertExpectedDirectory(target, record.directory);
    if (!registrationIsGone(record.administrationPath)) {
        refuseOwnership('worktree registration is still active');
    }
    const before = snapshotRemainderTree(target, record.directory, record.gitfileContent, record.gitfilePresent);
    if (before.digest !== record.remainderDigest) {
        refuseOwnership('failed-removal remainder contents changed since ownership was recorded');
    }
    assertExpectedDirectory(target, record.directory);
    beforeDelete?.();
    try {
        rmSync(target, { recursive: true, force: false });
    } catch (error) {
        try {
            recordPartialRemainder(commonGitDir, target, record, before, error);
        } catch (updateError) {
            process.stderr.write(`failed to update partial remainder record: ${sanitizeFailureReason(updateError)}\n`);
        }
        throw error;
    }
    if (!folderIsAbsent(target)) {
        throw new Error(`failed to remove owned remainder directory: ${target}`);
    }
}

export function shellFailedRemovalOwnershipPort(
    shell: OwnershipShell,
    primaryRoot: string
): FailedRemovalOwnershipPort {
    const commonGitDir = () => resolveCommonGitDir(shell, primaryRoot);
    return {
        commonGitDir,
        capture: (target, lane, repository) => captureOwnership(commonGitDir, primaryRoot, target, lane, repository),
        preserve: (preRemoval, error) => preserveOwnership(commonGitDir, preRemoval, error),
        hasPreserved: (target) => hasOwnershipRecord(commonGitDir(), target),
        read: (target) => readOwnershipRecord(commonGitDir(), target),
        removeRemainder: (target, record, beforeDelete) =>
            removeOwnedRemainder(commonGitDir, target, record, beforeDelete),
        clear: (target) => clearOwnershipRecord(commonGitDir(), target),
    };
}

export type RetryOwnedRemainderOptions<Proof> = {
    target: string;
    canonicalRoot: string;
    canonicalTarget: string;
    repository: string;
    worktrees: readonly { path: string }[];
    ownership: FailedRemovalOwnershipPort;
    currentDirectory: () => string;
    active: (path: string) => boolean;
    hasRegisteredMatch: () => boolean;
    clearGuardFailure: (laneName: string) => void;
    expected?: LaneIdentity;
    validateBranchOwnership: (branch: string, head: string, repository: string) => Proof;
    validateDetachedReviewOwnership: (target: string, head: string, repository: string) => Proof;
};

function assertManagedRemainderPath(
    record: FailedRemovalOwnershipRecord,
    target: string,
    canonicalRoot: string,
    canonicalTarget: string,
    worktrees: readonly { path: string }[]
): void {
    if (hasNestedWorktree(canonicalTarget, worktrees)) {
        refuseOwnership(`${target} contains a nested registered worktree`);
    }
    if (record.detached) {
        if (!isCanonicalReviewLanePath(canonicalTarget, canonicalRoot)) {
            refuseOwnership(`${target} is not a valid managed lane remainder`);
        }
        return;
    }
    const agentRoot = join(canonicalRoot, '.agents', 'worktrees');
    if (record.customLaneId === undefined) {
        if (canonicalTarget === agentRoot || !containsPath(agentRoot, canonicalTarget)) {
            refuseOwnership(`${target} is not a valid managed lane remainder`);
        }
        return;
    }
    if (!isCustomCleanupPath(canonicalRoot, canonicalTarget, record.customLaneId)) {
        refuseOwnership(`${target} is not a valid managed lane remainder`);
    }
}

function assertExpectedRemainderIdentity(
    record: FailedRemovalOwnershipRecord,
    expected: LaneIdentity | undefined
): void {
    if (expected === undefined) {
        return;
    }
    const matches =
        expected.path === record.path &&
        expected.head === record.head &&
        expected.branch === record.branch &&
        expected.detached === record.detached &&
        expected.customLaneId === record.customLaneId &&
        expected.directory !== undefined &&
        sameDirectoryStat(expected.directory, record.directory);
    if (!matches) {
        refuseOwnership('queued worktree identity changed');
    }
}

function assertRecordMatchesTarget<Proof>(
    record: FailedRemovalOwnershipRecord,
    options: RetryOwnedRemainderOptions<Proof>
): void {
    const { target, canonicalRoot, canonicalTarget, repository, worktrees, ownership, expected } = options;
    const validBranch = record.detached || record.branch !== '';
    const matchesTarget =
        record.repository.toLowerCase() === repository.toLowerCase() &&
        record.primaryRoot === canonicalRoot &&
        record.path === canonicalTarget &&
        validBranch &&
        record.head !== '';
    if (!matchesTarget) {
        refuseOwnership('failed-removal ownership record does not match this repository or worktree');
    }
    if (resolve(record.path, record.gitfileContent.slice('gitdir: '.length)) !== record.administrationPath) {
        refuseOwnership('failed-removal ownership gitfile does not match administration path');
    }
    if (dirname(record.administrationPath) !== join(ownership.commonGitDir(), 'worktrees')) {
        refuseOwnership('failed-removal ownership administration path is outside this repository');
    }
    if (!registrationIsGone(record.administrationPath) || canonicalTarget === canonicalRoot) {
        refuseOwnership('worktree registration is still active or targets the primary checkout');
    }
    assertManagedRemainderPath(record, target, canonicalRoot, canonicalTarget, worktrees);
    assertExpectedRemainderIdentity(record, expected);
}

export function retryOwnedRemainder<Proof>(options: RetryOwnedRemainderOptions<Proof>): void {
    const { target, canonicalTarget, repository, ownership } = options;
    const record = ownership.read(target);
    if (record === undefined) {
        throw new Error(`${target} is not a registered worktree`);
    }
    assertRecordMatchesTarget(record, options);
    if (containsPath(canonicalTarget, options.currentDirectory()) || options.active(target)) {
        refuseOwnership('worktree is active in this or another process');
    }
    const validate = () => {
        if (record.detached) {
            return options.validateDetachedReviewOwnership(target, record.head, repository);
        }
        return options.validateBranchOwnership(record.branch, record.head, repository);
    };
    const initial = validate();
    const final = validate();
    if (JSON.stringify(initial) !== JSON.stringify(final) || options.hasRegisteredMatch()) {
        refuseOwnership('worktree authority or registration changed during removal');
    }
    if (options.active(target) || containsPath(canonicalTarget, options.currentDirectory())) {
        refuseOwnership('worktree changed during removal');
    }
    const laneName = record.customLaneId ?? basename(target);
    if (!folderIsAbsent(target)) {
        ownership.removeRemainder(target, record);
    }
    ownership.clear(target);
    options.clearGuardFailure(laneName);
}
