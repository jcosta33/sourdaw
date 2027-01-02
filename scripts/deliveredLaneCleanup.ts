import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { type DeliveredLane, type PullRequestSnapshot } from './delivery/contracts.ts';
import { hasNestedWorktree, isCustomCleanupPath, readCustomLaneId } from './customLanePath.ts';
import { trustedDeliveryGitEnv } from './deliveryGit.ts';
import { AUTHOR_LOCK_REASON } from './githubAppIdentity.ts';
import { disposableIgnored, listIgnored } from './lane-removal/disposable.ts';
import { parseWorktrees } from './lane-removal/targets.ts';
import { administrationDirectory, laneIdentity, runningOperation, sameLaneIdentity, worktreeCheckoutViolation } from './laneOperationProbe.ts';
import { isLaneBranch } from './prContract.ts';
import { parseLaneStack } from './stackedLanes.ts';

export class CleanupRefusal extends Error {}

function gitPort(root: string) {
    return {
        capture: (_command: string, args: string[], options?: { preserveStdout?: true }): string => {
            const result = spawnSync('git', args, {
                cwd: root,
                env: trustedDeliveryGitEnv(),
                encoding: 'utf8',
                shell: false,
                maxBuffer: 64 * 1024 * 1024,
            });
            if (result.error !== undefined || result.status !== 0) {
                throw new Error('Git inspection or operation failed');
            }
            return options?.preserveStdout === true ? result.stdout : result.stdout.trim();
        },
    };
}

function inventory(root: string) {
    return parseWorktrees(gitPort(root).capture('git', ['worktree', 'list', '--porcelain', '-z']));
}

export function prepareDeliveredLane(root: string, snapshot: PullRequestSnapshot): DeliveredLane | undefined {
    if (snapshot.isCrossRepository !== false || !isLaneBranch(snapshot.headRefName) || !/^[0-9a-f]{40}$/.test(snapshot.headRefOid)) {
        return undefined;
    }
    const lanes = inventory(root).filter((lane) => lane.branch === snapshot.headRefName);
    const [lane] = lanes;
    if (lanes.length === 0) {
        return undefined;
    }
    if (lanes.length !== 1 || lane === undefined || lane.head !== snapshot.headRefOid ||
        lane.bare || lane.detached || lane.prunable || !lane.locked || lane.lockReason !== AUTHOR_LOCK_REASON) {
        throw new CleanupRefusal('matching worktree is changed or lacks its author lock');
    }
    const customLaneId = readCustomLaneId(root, lane.path);
    const managedRoot = join(realpathSync(root), '.agents', 'worktrees');
    if (lane.path === realpathSync(root) || hasNestedWorktree(lane.path, inventory(root)) ||
        (customLaneId === undefined ? dirname(lane.path) !== managedRoot :
            !isCustomCleanupPath(root, lane.path, customLaneId))) {
        throw new CleanupRefusal('matching worktree is outside the managed lane or contains another worktree');
    }
    const shell = gitPort(root);
    if (worktreeCheckoutViolation(lane.path, shell, root, false) !== undefined) {
        throw new CleanupRefusal('matching worktree has an invalid Git registration');
    }
    return laneIdentity(lane, customLaneId);
}

export function removeDeliveredLane(root: string, expected: DeliveredLane): void {
    const branch = expected.branch;
    if (branch === undefined || expected.directory === undefined) {
        throw new CleanupRefusal('delivered lane has no branch or directory');
    }
    const shell = gitPort(root);
    function verify(locked: boolean) {
        const lanes = inventory(root);
        const matches = lanes.filter((lane) => lane.path === expected.path);
        const [lane] = matches;
        if (matches.length !== 1 || lane === undefined || lane.locked !== locked ||
            (locked && lane.lockReason !== AUTHOR_LOCK_REASON) || lane.bare || lane.detached || lane.prunable ||
            hasNestedWorktree(lane.path, lanes)) {
            throw new CleanupRefusal('worktree registration or author lock changed');
        }
        const id = readCustomLaneId(root, lane.path);
        if (!sameLaneIdentity(expected, laneIdentity(lane, id))) {
            throw new CleanupRefusal('worktree identity changed');
        }
        const violation = worktreeCheckoutViolation(lane.path, shell, root, false);
        if (violation !== undefined) {
            throw new CleanupRefusal('worktree checkout registration is invalid');
        }
        const indexFlags = shell.capture('git', ['-C', lane.path, 'ls-files', '-v', '-z'], { preserveStdout: true });
        if (indexFlags.split('\0').some((entry) => /^[a-zS] /.test(entry))) {
            throw new CleanupRefusal('worktree index hides tracked changes; local branch retained');
        }
        if (runningOperation(lane.path, shell, root) !== undefined ||
            shell.capture('git', ['-C', lane.path, 'status', '--porcelain=v1', '--untracked-files=all']) !== '' ||
            listIgnored(lane.path, shell).some((path) => !disposableIgnored(path))) {
            throw new CleanupRefusal('worktree has changes, protected ignored data, or an in-progress Git operation');
        }
    }
    const assertNoStackChildren = () => {
        const branches = shell.capture('git', ['for-each-ref', '--format=%(refname:strip=2)', 'refs/heads/']);
        const localBranches = new Set(branches.split('\n').filter(Boolean));
        const directory = join(root, '.agents', 'lane-stacks');
        const entry = lstatSync(directory, { throwIfNoEntry: false });
        if (entry === undefined) {
            return;
        }
        if (!entry.isDirectory() || realpathSync(directory) !== directory) {
            throw new CleanupRefusal('stack descriptor directory is not canonical');
        }
        for (const name of readdirSync(directory)) {
            if (!/^[0-9a-f]{64}\.json$/.test(name)) {
                continue;
            }
            const descriptor = parseLaneStack(JSON.parse(readFileSync(join(directory, name), 'utf8')));
            if (localBranches.has(descriptor.childBranch) && descriptor.parentBranch === branch) {
                throw new CleanupRefusal('a local stack still depends on the delivered branch');
            }
        }
    };
    const ref = 'refs/heads/' + branch;
    const assertDirectRef = () => {
        const state = shell.capture('git', ['for-each-ref', '--format=%(refname) %(objectname) %(symref)', ref]);
        if (state !== ref + ' ' + expected.head) {
            throw new CleanupRefusal('local branch changed; branch retained');
        }
    };
    const assertBranchAvailable = (except?: string) => {
        for (const lane of inventory(root)) {
            if (lane.path === except) {
                continue;
            }
            if (lane.branch === branch) {
                throw new CleanupRefusal('local branch is checked out elsewhere');
            }
            if (lane.detached) {
                const admin = administrationDirectory(lane.path, shell, root);
                if (runningOperation(lane.path, shell, root) !== undefined || existsSync(join(admin, 'BISECT_START'))) {
                    throw new CleanupRefusal('a detached worktree has an in-progress Git operation; local branch retained');
                }
            }
        }
    };
    assertNoStackChildren();
    assertDirectRef();
    assertBranchAvailable(expected.path);
    verify(true);
    shell.capture('git', ['worktree', 'unlock', expected.path]);
    try {
        verify(false);
        shell.capture('git', ['worktree', 'remove', expected.path]);
    } catch (error) {
        const survivor = inventory(root).find((lane) => lane.path === expected.path);
        if (survivor === undefined) {
            throw new CleanupRefusal('Git dropped the registration during removal; inspect the remaining folder and local branch');
        }
        if (lstatSync(expected.path, { throwIfNoEntry: false }) === undefined) {
            throw new CleanupRefusal('worktree folder is missing; registration and local branch retained');
        }
        if (!survivor.locked &&
            sameLaneIdentity(expected, laneIdentity(survivor, readCustomLaneId(root, survivor.path)))) {
            shell.capture('git', ['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, expected.path]);
        }
        if (error instanceof CleanupRefusal) {
            throw error;
        }
        throw new CleanupRefusal('Git refused worktree removal; inspect the retained worktree and local branch');
    }
    if (lstatSync(expected.path, { throwIfNoEntry: false }) !== undefined ||
        inventory(root).some((lane) => lane.path === expected.path || lane.branch === branch)) {
        throw new CleanupRefusal('worktree removal incomplete; local branch retained');
    }
    assertNoStackChildren();
    assertDirectRef();
    assertBranchAvailable();
    try {
        shell.capture('git', ['update-ref', '--no-deref', '-d', ref, expected.head]);
    } catch {
        throw new CleanupRefusal('worktree removed; local branch deletion failed, inspect the branch');
    }
}
