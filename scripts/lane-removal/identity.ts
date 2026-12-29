import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

import {
    customLaneStillBound,
    hasNestedWorktree,
    readCustomLaneId,
    type CustomLaneBinding,
} from '../customLanePath.ts';
import { AUTHOR_LOCK_REASON, removalLockPid } from '../githubAppIdentity.ts';
import {
    folderIsAbsent,
    isCanonicalDirectory,
    sameLaneIdentity,
    type LaneIdentity,
} from '../laneOperationProbe.ts';

import { type LaneRemovalPort, type Worktree, fail, refuse } from './contracts.ts';
import { disposableIgnored } from './disposable.ts';
import { canonicalPath, inside, isExpectedReviewLanePath, matchingWorktrees } from './targets.ts';

export type LocatedLane = Worktree & { customLane?: CustomLaneBinding };

export function locateAgentWorktree(target: string, verb: string, port: LaneRemovalPort): LocatedLane {
    const worktrees = port.worktrees();
    const root = worktrees[0];
    if (root === undefined) {
        fail('repository has no worktree state');
    }
    const canonicalRoot = canonicalPath(root.path);
    const canonicalTarget = canonicalPath(target);
    const matches = matchingWorktrees(target, worktrees);
    if (matches.length === 0) {
        fail(`${target} is not a registered worktree`);
    }
    if (matches.length !== 1) {
        refuse(`${target} does not identify one registered worktree`);
    }
    const [lane] = matches;
    if (lane === undefined) {
        refuse(`${target} does not identify one registered worktree`);
    }
    if (canonicalTarget === canonicalRoot) {
        refuse(`refusing to ${verb} the primary worktree`);
    }
    const agentRoot = canonicalPath(join(canonicalRoot, '.agents', 'worktrees'));
    const customLaneId = readCustomLaneId(canonicalRoot, lane.path);
    if (
        customLaneId === undefined &&
        (canonicalTarget === agentRoot || !inside(agentRoot, canonicalTarget)) &&
        !(lane.detached && lane.branch === undefined && isExpectedReviewLanePath(canonicalTarget, canonicalRoot))
    ) {
        refuse(`${target} is not an agent worktree`);
    }
    if (inside(canonicalTarget, canonicalPath(port.currentDirectory()))) {
        refuse(`refusing to ${verb} the active worktree`);
    }
    if (port.active(target)) {
        refuse('worktree is active in another process');
    }
    if (customLaneId === undefined) {
        return lane;
    }
    if (hasNestedWorktree(canonicalTarget, worktrees)) {
        refuse('explicit lane contains a registered worktree');
    }
    return { ...lane, customLane: { primaryRoot: canonicalRoot, id: customLaneId } };
}

/**
 * Lock admission shared by both exits. A dead `lane-remove:<pid>` lock is stale leftover and is
 * cleared before retrying; the author lock marks the lane's owner and callers handle it themselves;
 * anything else is a foreign tool's claim on the worktree.
 */
function admitLaneLock(
    target: string,
    lane: LocatedLane,
    port: LaneRemovalPort,
    retry: () => LocatedLane
): LocatedLane {
    if (!lane.locked) {
        return lane;
    }
    const stalePid = removalLockPid(lane.lockReason);
    if (stalePid !== undefined && !port.processAlive(stalePid)) {
        port.unlock(target);
        return retry();
    }
    if (lane.lockReason === AUTHOR_LOCK_REASON) {
        return lane;
    }
    return refuse('worktree is locked or shared');
}

export function identifyLane(target: string, port: LaneRemovalPort): LocatedLane {
    const lane = locateAgentWorktree(target, 'remove', port);
    const root = port.worktrees()[0];
    if (root === undefined) {
        fail('repository has no worktree state');
    }
    const isReviewLane = lane.detached && lane.branch === undefined && isExpectedReviewLanePath(lane.path, root.path);
    if (lane.bare || lane.prunable || (!isReviewLane && (lane.detached || lane.branch === undefined))) {
        refuse('worktree ownership is unknown');
    }
    return admitLaneLock(target, lane, port, () => identifyLane(target, port));
}

/**
 * Stranding has no ownership to prove — an unproven head or a missing branch is exactly why a lane
 * ends up stranded — so this admits what `identifyLane` refuses: detached and branchless lanes.
 */
export function identifyStrandLane(target: string, port: LaneRemovalPort): LocatedLane {
    const lane = locateAgentWorktree(target, 'strand', port);
    if (lane.bare || lane.prunable) {
        refuse('worktree holds no directory to strand');
    }
    return admitLaneLock(target, lane, port, () => identifyStrandLane(target, port));
}

export function laneIdentity(
    lane: Worktree,
    customLaneId?: string,
    locateAdministration?: (path: string) => string
): LaneIdentity {
    const entry = lstatSync(lane.path, { throwIfNoEntry: false });
    if (entry !== undefined) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || realpathSync(lane.path) !== lane.path) {
            refuse('worktree path is not a canonical regular directory');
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
        refuse(`worktree administration directory is not canonical: ${adminPath}`);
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

export function assertLocalRemovalState(target: string, expected: LocatedLane, port: LaneRemovalPort): void {
    const worktrees = port.worktrees();
    const current = matchingWorktrees(target, worktrees);
    const currentWorktree = current[0];
    if (
        current.length !== 1 ||
        currentWorktree === undefined ||
        currentWorktree.head !== expected.head ||
        currentWorktree.branch !== expected.branch ||
        currentWorktree.detached !== expected.detached ||
        currentWorktree.path !== expected.path ||
        !customLaneStillBound(expected, worktrees)
    ) {
        refuse('worktree identity changed during removal');
    }
    if (
        port.dirty(target, expected.head) ||
        port.active(target) ||
        port.operation(target) !== undefined ||
        port.ignored(target).some((path) => !disposableIgnored(path))
    ) {
        refuse('worktree changed during removal');
    }
}

function matchesSurvivorIdentity(
    survivor: Worktree,
    expected: LaneIdentity,
    lane: LocatedLane,
    port: LaneRemovalPort
): boolean {
    try {
        if (expected.directory !== undefined) {
            if (!isCanonicalDirectory(survivor.path)) {
                return false;
            }
        } else if (
            !folderIsAbsent(survivor.path) ||
            port.administrationDirectory === undefined ||
            !isCanonicalDirectory(expected.administration.path)
        ) {
            return false;
        }
        return sameLaneIdentity(expected, laneIdentity(survivor, lane.customLane?.id, port.administrationDirectory));
    } catch (error) {
        if (error instanceof Error) {
            return false;
        }
        throw error;
    }
}

/**
 * The author lock is dropped just before the native removal; when that removal fails and leaves the
 * same lane behind unlocked, the owner's lock goes back on rather than leave the lane unclaimed.
 */
export function restoreAuthorLock(
    target: string,
    lane: LocatedLane,
    port: LaneRemovalPort,
    expected?: LaneIdentity
): boolean {
    const worktrees = port.worktrees();
    const remaining = matchingWorktrees(target, worktrees);
    const [survivor] = remaining;
    if (
        remaining.length === 1 &&
        survivor !== undefined &&
        survivor.head === lane.head &&
        survivor.branch === lane.branch &&
        survivor.detached === lane.detached &&
        !survivor.locked &&
        customLaneStillBound(lane, worktrees) &&
        (expected === undefined || matchesSurvivorIdentity(survivor, expected, lane, port))
    ) {
        port.lock(target, AUTHOR_LOCK_REASON);
        return true;
    }
    return false;
}

export function assertExpectedIdentity(
    expected: LaneIdentity | undefined,
    lane: LocatedLane,
    port: LaneRemovalPort
): void {
    if (
        expected !== undefined &&
        !sameLaneIdentity(expected, laneIdentity(lane, lane.customLane?.id, port.administrationDirectory))
    ) {
        refuse('queued worktree identity changed');
    }
}
