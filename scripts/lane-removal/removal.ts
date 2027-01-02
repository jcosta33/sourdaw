import {
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    openSync,
    readSync,
    realpathSync,
    type BigIntStats,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { hasNestedWorktree, readCustomLaneId } from '../customLanePath.ts';
import { AUTHOR_LOCK_REASON } from '../githubAppIdentity.ts';
import { LaneSafetyRefusal, runningOperation, type LaneIdentity } from '../laneOperationProbe.ts';
import { retryOwnedRemainder, sanitizeFailureReason, type PreRemovalOwnership } from '../laneRemovalOwnership.ts';

import { type LaneRemovalPort, type ShellRunner, type Worktree, fail, refuse } from './contracts.ts';
import { disposableIgnored, listIgnored } from './disposable.ts';
import {
    assertExpectedIdentity,
    assertLocalRemovalState,
    identifyLane,
    restoreAuthorLock,
    type LocatedLane,
} from './identity.ts';
import {
    validateBranchPullRequestOwnership,
    validateDetachedReviewPullRequestOwnership,
    validateOwnership,
} from './ownership.ts';
import { shellPort } from './shell.ts';
import { canonicalPath, inside, matchingWorktrees } from './targets.ts';

function retryOwnedRemainderLane(
    target: string,
    port: LaneRemovalPort,
    repository: string,
    worktrees: Worktree[],
    expected: LaneIdentity | undefined
): boolean {
    const ownership = port.ownership;
    if (ownership === undefined || matchingWorktrees(target, worktrees).length > 0) {
        return false;
    }
    const root = worktrees[0] ?? fail('repository has no worktree state');
    retryOwnedRemainder({
        target,
        canonicalRoot: canonicalPath(root.path),
        canonicalTarget: canonicalPath(target),
        repository,
        worktrees,
        ownership,
        currentDirectory: () => canonicalPath(port.currentDirectory()),
        active: (path) => port.active(path),
        hasRegisteredMatch: () => matchingWorktrees(target, port.worktrees()).length > 0,
        clearGuardFailure: (laneName) => port.clearGuardFailure(laneName),
        expected,
        validateBranchOwnership: (branch, head, repo) => validateBranchPullRequestOwnership(branch, head, repo, port),
        validateDetachedReviewOwnership: (path, head, repo) =>
            validateDetachedReviewPullRequestOwnership(path, head, repo, port),
    });
    return true;
}

function capturePreRemovalOwnership(
    target: string,
    lane: LocatedLane,
    repository: string,
    port: LaneRemovalPort,
    authorLocked: boolean
): PreRemovalOwnership | undefined {
    if ((authorLocked && !lane.detached && lane.branch !== undefined) || (lane.detached && lane.branch === undefined)) {
        return port.ownership?.capture(target, lane, repository);
    }
    return undefined;
}

function preserveFailedRemoval(
    preRemoval: PreRemovalOwnership | undefined,
    error: unknown,
    port: LaneRemovalPort,
    target: string
): void {
    if (preRemoval === undefined || matchingWorktrees(target, port.worktrees()).length > 0) {
        return;
    }
    try {
        port.ownership?.preserve(preRemoval, error);
    } catch (preserveError) {
        if (error instanceof LaneSafetyRefusal) {
            process.stderr.write(`failed to preserve remainder ownership: ${sanitizeFailureReason(preserveError)}\n`);
            return;
        }
        throw new Error(
            `${sanitizeFailureReason(error)} (ownership preservation failed: ${sanitizeFailureReason(preserveError)})`,
            { cause: preserveError }
        );
    }
}

export function removeLane(target: string, port: LaneRemovalPort, expected?: LaneIdentity): void {
    port.fetch();
    const repository = port.repository();
    const worktrees = port.worktrees();
    if (retryOwnedRemainderLane(target, port, repository, worktrees, expected)) {
        return;
    }
    const lane = identifyLane(target, port);
    assertExpectedIdentity(expected, lane, port);
    const laneName = lane.customLane?.id ?? basename(target);
    const authorLocked = lane.locked && lane.lockReason === AUTHOR_LOCK_REASON;
    if (!authorLocked) {
        port.lock(target);
    }
    let releaseOnFailure = !authorLocked;
    try {
        const initial = validateOwnership(target, lane, repository, port);
        const final = validateOwnership(target, lane, repository, port);
        if (JSON.stringify(initial) !== JSON.stringify(final)) {
            refuse('worktree authority changed during removal');
        }
        assertLocalRemovalState(target, lane, port);
        assertExpectedIdentity(expected, lane, port);
        const preRemoval = capturePreRemovalOwnership(target, lane, repository, port, authorLocked);
        port.unlock(target);
        releaseOnFailure = false;
        let removeAttempted = false;
        try {
            // Native, deliberately without --force: Git remains the last dirt/submodule gate.
            assertLocalRemovalState(target, lane, port);
            assertExpectedIdentity(expected, lane, port);
            removeAttempted = true;
            port.remove(target);
        } catch (error) {
            const relocked = authorLocked ? restoreAuthorLock(target, lane, port, expected) : false;
            preserveFailedRemoval(removeAttempted && !relocked ? preRemoval : undefined, error, port, target);
            throw error;
        }
        port.ownership?.clear(target);
        port.clearGuardFailure(laneName);
    } finally {
        if (releaseOnFailure) {
            port.unlock(target);
        }
    }
}

type DirectoryStamp = { dev: bigint; ino: bigint; birthtimeNs: bigint };
type MetadataStamp = DirectoryStamp & { size: bigint; mtimeNs: bigint; ctimeNs: bigint };

type DeliveredLane = {
    path: string;
    branch: string;
    head: string;
    customLaneId?: string;
    directory: DirectoryStamp;
    administration: { path: string; directory: DirectoryStamp };
};

function directoryStat(path: string): DirectoryStamp {
    const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (entry === undefined || !entry.isDirectory() || entry.isSymbolicLink() || realpathSync(path) !== path) {
        return refuse('worktree directory is not canonical');
    }
    return { dev: entry.dev, ino: entry.ino, birthtimeNs: entry.birthtimeNs };
}

function sameDirectoryStamp(left: DirectoryStamp, right: DirectoryStamp): boolean {
    return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function fileStamp(entry: BigIntStats | undefined): MetadataStamp {
    if (entry === undefined || !entry.isFile() || entry.isSymbolicLink() || entry.size > 16_384n) {
        return refuse('worktree administration file is not canonical');
    }
    return {
        dev: entry.dev,
        ino: entry.ino,
        birthtimeNs: entry.birthtimeNs,
        size: entry.size,
        mtimeNs: entry.mtimeNs,
        ctimeNs: entry.ctimeNs,
    };
}

function metadataStamp(path: string): MetadataStamp {
    const stamp = fileStamp(lstatSync(path, { bigint: true, throwIfNoEntry: false }));
    if (realpathSync(path) !== path) {
        return refuse('worktree administration file is not canonical');
    }
    return stamp;
}

function sameMetadataStamp(left: MetadataStamp, right: MetadataStamp): boolean {
    return (
        sameDirectoryStamp(left, right) &&
        left.size === right.size &&
        left.mtimeNs === right.mtimeNs &&
        left.ctimeNs === right.ctimeNs
    );
}

function metadataFile(path: string) {
    const stamp = metadataStamp(path);
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
    const descriptor = openSync(path, flags);
    try {
        if (!sameMetadataStamp(stamp, fileStamp(fstatSync(descriptor, { bigint: true })))) {
            return refuse('worktree administration file changed');
        }
        const buffer = Buffer.alloc(16_385);
        let length = 0;
        while (length < buffer.length) {
            const count = readSync(descriptor, buffer, length, buffer.length - length, null);
            if (count === 0) {
                break;
            }
            length += count;
        }
        const text = buffer
            .subarray(0, length)
            .toString('utf8')
            .replace(/\r?\n$/, '');
        if (
            length > 16_384 ||
            text.includes('\0') ||
            !sameMetadataStamp(stamp, fileStamp(fstatSync(descriptor, { bigint: true }))) ||
            !sameMetadataStamp(stamp, metadataStamp(path))
        ) {
            return refuse('worktree administration file changed');
        }
        return { path, stamp, text };
    } finally {
        closeSync(descriptor);
    }
}

function directBranchHead(branch: string, shell: ShellRunner): string | undefined {
    const ref = `refs/heads/${branch}`;
    const rows = shell
        .capture('git', ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', ref])
        .split(/\r?\n/)
        .map((row) => row.split('\0'))
        .filter(([name]) => name === ref);
    const [row] = rows;
    if (rows.length !== 1 || row === undefined || row.length !== 3 || row[2] !== '') {
        return undefined;
    }
    return row[1];
}

function registeredDeliveredLane(
    worktrees: Worktree[],
    primaryRoot: string,
    branch: string,
    head: string,
    locked: boolean
) {
    const root = worktrees[0];
    const matches = worktrees.filter((lane) => lane.branch === branch);
    const [lane] = matches;
    if (
        root === undefined ||
        realpathSync(root.path) !== primaryRoot ||
        matches.length !== 1 ||
        lane === undefined ||
        lane.head !== head ||
        lane.bare ||
        lane.detached ||
        lane.prunable ||
        lane.locked !== locked ||
        (locked && lane.lockReason !== AUTHOR_LOCK_REASON)
    ) {
        return refuse('delivered branch does not identify one expected author lane');
    }
    return { lane, worktrees };
}

function deliveredAdministration(primaryRoot: string, path: string, branch: string, shell: ShellRunner) {
    const directory = directoryStat(path);
    const dotGit = metadataFile(join(path, '.git'));
    if (!dotGit.text.startsWith('gitdir: ')) {
        return refuse('worktree gitfile is invalid');
    }
    const administration = resolve(path, dotGit.text.slice('gitdir: '.length));
    const common = realpathSync(
        resolve(shell.capture('git', ['-C', primaryRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir']))
    );
    if (dirname(administration) !== join(common, 'worktrees')) {
        return refuse('worktree administration is outside the repository registry');
    }
    const adminDirectory = directoryStat(administration);
    const backlink = metadataFile(join(administration, 'gitdir'));
    const commonLink = metadataFile(join(administration, 'commondir'));
    const adminHead = metadataFile(join(administration, 'HEAD'));
    if (
        resolve(administration, backlink.text) !== dotGit.path ||
        realpathSync(resolve(administration, commonLink.text)) !== common ||
        adminHead.text !== `ref: refs/heads/${branch}`
    ) {
        return refuse('worktree administration does not bind the expected checkout');
    }
    return { directory, administration, common, adminDirectory, files: [dotGit, backlink, commonLink, adminHead] };
}

function managedDeliveredPath(
    primaryRoot: string,
    path: string,
    worktrees: Worktree[],
    port: ReturnType<typeof shellPort>
) {
    const managed = dirname(path) === join(primaryRoot, '.agents', 'worktrees');
    const customLaneId = managed ? undefined : readCustomLaneId(primaryRoot, path);
    if (
        path === primaryRoot ||
        realpathSync(path) !== path ||
        (!managed && customLaneId === undefined) ||
        inside(path, canonicalPath(port.currentDirectory())) ||
        hasNestedWorktree(path, worktrees)
    ) {
        return refuse('delivered worktree is not a canonical managed checkout');
    }
    return { path, customLaneId };
}

function readDeliveredLane(
    primaryRoot: string,
    branch: string,
    head: string,
    shell: ShellRunner,
    locked: boolean
): DeliveredLane {
    const port = shellPort(shell, primaryRoot);
    const { lane, worktrees } = registeredDeliveredLane(port.worktrees(), primaryRoot, branch, head, locked);
    if (directBranchHead(branch, shell) !== head) {
        return refuse('delivered branch does not identify one expected author lane');
    }
    const { path, customLaneId } = managedDeliveredPath(primaryRoot, lane.path, worktrees, port);
    const facts = deliveredAdministration(primaryRoot, path, branch, shell);
    const gitAtLane = (args: string[]) => shell.capture('git', ['-C', path, ...args]);
    const identity = gitAtLane([
        'rev-parse',
        '--show-toplevel',
        '--absolute-git-dir',
        '--path-format=absolute',
        '--git-common-dir',
        '--verify',
        'HEAD',
    ]).split(/\r?\n/);
    const [top, gitDir, commonDir, oid] = identity;
    if (
        identity.length !== 4 ||
        top === undefined ||
        gitDir === undefined ||
        commonDir === undefined ||
        realpathSync(resolve(top.trim())) !== path ||
        realpathSync(resolve(gitDir.trim())) !== facts.administration ||
        realpathSync(resolve(commonDir.trim())) !== facts.common ||
        oid !== head ||
        gitAtLane(['symbolic-ref', '--no-recurse', 'HEAD']) !== `refs/heads/${branch}` ||
        directBranchHead(branch, shell) !== head
    ) {
        return refuse('Git does not identify the expected checkout');
    }
    const current = registeredDeliveredLane(port.worktrees(), primaryRoot, branch, head, locked);
    if (current.lane.path !== path) {
        return refuse('worktree registration changed during inspection');
    }
    for (const file of facts.files) {
        if (!sameMetadataStamp(file.stamp, metadataStamp(file.path))) {
            return refuse('worktree administration changed during inspection');
        }
    }
    if (
        !sameDirectoryStamp(facts.directory, directoryStat(path)) ||
        !sameDirectoryStamp(facts.adminDirectory, directoryStat(facts.administration))
    ) {
        return refuse('worktree directory changed during inspection');
    }
    return {
        path,
        branch,
        head,
        customLaneId,
        directory: facts.directory,
        administration: { path: facts.administration, directory: facts.adminDirectory },
    };
}

function sameDeliveredLane(expected: DeliveredLane, actual: DeliveredLane): boolean {
    return (
        expected.path === actual.path &&
        expected.branch === actual.branch &&
        expected.head === actual.head &&
        expected.customLaneId === actual.customLaneId &&
        expected.administration.path === actual.administration.path &&
        sameDirectoryStamp(expected.directory, actual.directory) &&
        sameDirectoryStamp(expected.administration.directory, actual.administration.directory)
    );
}

export function captureDeliveredLane(
    primaryRoot: string,
    snapshot: { headRefName: string; headRefOid: string; isCrossRepository?: boolean },
    shell: ShellRunner
): DeliveredLane {
    if (snapshot.isCrossRepository !== false) {
        return refuse('pull request is not proven to belong to this repository');
    }
    return readDeliveredLane(primaryRoot, snapshot.headRefName, snapshot.headRefOid, shell, true);
}

function assertDeliveredLaneRemovable(
    primaryRoot: string,
    lane: DeliveredLane,
    shell: ShellRunner,
    locked: boolean
): void {
    const current = readDeliveredLane(primaryRoot, lane.branch, lane.head, shell, locked);
    if (!sameDeliveredLane(lane, current)) {
        refuse('delivered worktree identity changed');
    }
    if (
        shell.capture('git', [
            '--no-optional-locks',
            '-C',
            lane.path,
            'status',
            '--porcelain=v1',
            '--untracked-files=all',
        ]) !== '' ||
        runningOperation(lane.path, shell, primaryRoot) !== undefined ||
        listIgnored(lane.path, shell).some((path) => !disposableIgnored(path))
    ) {
        refuse('delivered worktree contains changes, protected ignored data, or an active Git operation');
    }
    const index = shell.capture('git', ['-C', lane.path, 'ls-files', '-v', '--stage', '-z'], { preserveStdout: true });
    for (const entry of index.split('\0').filter((value) => value !== '')) {
        const match = /^([A-Za-z]) ([0-7]{6}) /.exec(entry);
        if (match === null || match[1] === 'S' || /^[a-z]$/.test(match[1] ?? '')) {
            refuse('delivered worktree contains protected index entries');
        }
        if (match[2] === '160000') {
            refuse('delivered worktree contains submodules');
        }
    }
    if (!sameDeliveredLane(lane, readDeliveredLane(primaryRoot, lane.branch, lane.head, shell, locked))) {
        refuse('delivered worktree identity changed');
    }
}

export function removeDeliveredLane(primaryRoot: string, lane: DeliveredLane, shell: ShellRunner): void {
    const port = shellPort(shell, primaryRoot);
    assertDeliveredLaneRemovable(primaryRoot, lane, shell, true);
    try {
        port.unlock(lane.path);
        assertDeliveredLaneRemovable(primaryRoot, lane, shell, false);
        port.remove(lane.path);
    } catch (error) {
        try {
            const registered = port.worktrees().filter((entry) => entry.branch === lane.branch);
            const alreadyLocked = registered.length === 1 && registered[0]?.lockReason === AUTHOR_LOCK_REASON;
            const survivor = readDeliveredLane(primaryRoot, lane.branch, lane.head, shell, alreadyLocked);
            if (!sameDeliveredLane(lane, survivor)) {
                refuse('surviving worktree generation changed');
            }
            if (!alreadyLocked) {
                port.lock(lane.path, AUTHOR_LOCK_REASON);
            }
        } catch (restoreError) {
            throw new Error(
                `removal failed for ${lane.path}: ${sanitizeFailureReason(error)}; branch retained and author lock restoration unproven: ${sanitizeFailureReason(restoreError)}`,
                { cause: restoreError }
            );
        }
        throw new Error(`removal failed for ${lane.path}; branch retained: ${sanitizeFailureReason(error)}`, {
            cause: error,
        });
    }
    const remaining = port.worktrees();
    if (
        lstatSync(lane.path, { throwIfNoEntry: false }) !== undefined ||
        lstatSync(lane.administration.path, { throwIfNoEntry: false }) !== undefined ||
        matchingWorktrees(lane.path, remaining).length > 0 ||
        remaining.some((worktree) => worktree.branch === lane.branch) ||
        directBranchHead(lane.branch, shell) !== lane.head
    ) {
        refuse(`removed worktree could not be confirmed for ${lane.path}; branch retained`);
    }
    if (remaining.some((worktree) => worktree.detached && port.operation(worktree.path) !== undefined)) {
        refuse(`another detached worktree has an active Git operation; branch retained: ${lane.branch}`);
    }
    try {
        shell.run('git', ['update-ref', '--no-deref', '-d', `refs/heads/${lane.branch}`, lane.head]);
    } catch (error) {
        throw new Error(`branch deletion failed for ${lane.branch}: ${sanitizeFailureReason(error)}`, { cause: error });
    }
    const ref = `refs/heads/${lane.branch}`;
    const refs = shell.capture('git', ['for-each-ref', '--format=%(refname)', ref]).split(/\r?\n/);
    if (refs.includes(ref)) {
        refuse(`branch deletion could not be confirmed for ${lane.branch}`);
    }
    console.log(`Removed delivered worktree ${lane.path} and branch ${lane.branch}`);
}
