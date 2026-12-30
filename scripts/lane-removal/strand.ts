import { basename } from 'node:path';

import { AUTHOR_LOCK_REASON } from '../githubAppIdentity.ts';
import { folderIsAbsent } from '../laneOperationProbe.ts';
import { PR_STATE } from '../prContract.ts';

import {
    type LaneRemovalPort,
    type LaneStrandPort,
    type StrandArgs,
    type Worktree,
    fail,
    refuse,
} from './contracts.ts';
import { disposableIgnored } from './disposable.ts';
import { assertLocalRemovalState, identifyStrandLane, restoreAuthorLock } from './identity.ts';
import { matchingWorktrees } from './targets.ts';

export const STRAND_USAGE = 'usage: pnpm lane:strand <worktree-path> --reason "<why this lane is being abandoned>"';

/**
 * Where strand receipts live: under the primary root, not under the lane. A receipt written inside
 * the worktree would be destroyed with it, and the whole point of the receipt is to outlive the
 * lane it records. `.agents/lane-strands/` is gitignored operational state, like review bundles.
 * Receipts are keyed by lane directory name, which is deterministic — the conflict rule in
 * `refuseReceiptConflict` is what keeps a reused name from spending another lane's record.
 */
export const STRAND_RECEIPTS_DIR = '.agents/lane-strands';

/**
 * A recorded SHA alone recovers nothing once its last ref is gone: an unpushed or detached commit
 * becomes unreachable when the worktree and branch are deleted, and `git gc` may prune it. This ref
 * in the shared repository keeps the stranded head reachable until a human deletes it.
 */
export function strandRef(laneName: string): string {
    return `refs/sourdaw/strands/${laneName}`;
}

export function parseStrandArgs(args: string[]): StrandArgs {
    // `args` starts at `--strand`; a reason that is missing, empty, or blank is no reason.
    const target = args[1];
    if (args.length !== 4 || args[2] !== '--reason' || args[3] === undefined || target === undefined) {
        fail(STRAND_USAGE);
    }
    if (target.startsWith('--')) {
        fail(STRAND_USAGE);
    }
    const reason = args[3].trim();
    if (reason === '') {
        fail('stranding a lane requires a non-empty --reason recording why its work is being abandoned');
    }
    return { target, reason };
}

type StrandSnapshot = {
    head: string;
    branch: string | null;
    ignored: string[];
};

/**
 * The strand gate: everything that keeps the act safe, nothing that proves the work landed —
 * proving that is `removeLane`'s job, and a lane whose proof cannot exist is why `lane:strand`
 * was called. Clean, idle, no ignored data of record, no operation in flight, and no open pull
 * request on the branch: an open pull request means the work is still live, and stranding it would
 * strand a review. Merged and closed pull requests pass: closed-without-receipt is exactly the
 * backlog this path exists to drain.
 */
function validateStrand(target: string, expected: Worktree, port: LaneRemovalPort): StrandSnapshot {
    const matches = matchingWorktrees(target, port.worktrees());
    const [current] = matches;
    if (
        matches.length !== 1 ||
        current === undefined ||
        current.path !== expected.path ||
        current.head !== expected.head ||
        current.branch !== expected.branch ||
        current.bare ||
        current.prunable ||
        !current.locked
    ) {
        refuse('worktree identity changed during stranding');
    }
    if (port.dirty(target, expected.head)) {
        refuse('worktree is dirty');
    }
    if (port.active(target)) {
        refuse('worktree is active in another process');
    }
    const ignored = port.ignored(target);
    const unsafeIgnored = ignored.filter((path) => !disposableIgnored(path));
    if (unsafeIgnored.length > 0) {
        refuse(`worktree contains ignored data: ${unsafeIgnored.slice(0, 3).join(', ')}`);
    }
    const operation = port.operation(target);
    if (operation !== undefined) {
        refuse(`worktree has an active ${operation}`);
    }
    if (expected.branch === undefined) {
        return { head: current.head, branch: null, ignored: [...ignored].sort() };
    }
    const open = port
        .pullRequests(expected.branch)
        .find((pullRequest) => pullRequest.state !== PR_STATE.MERGED && pullRequest.state !== PR_STATE.CLOSED);
    if (open !== undefined) {
        refuse(`PR #${open.number} is still active`);
    }
    if (port.dirty(target, expected.head) || port.active(target)) {
        refuse('worktree changed during stranding');
    }
    return { head: current.head, branch: expected.branch, ignored: [...ignored].sort() };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordedReceiptHead(existing: string): string | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(existing);
    } catch (error) {
        if (error instanceof SyntaxError) {
            return undefined;
        }
        throw error;
    }
    if (!isRecord(parsed)) {
        return undefined;
    }
    return typeof parsed.head === 'string' ? parsed.head : undefined;
}

/**
 * Lane directory names are deterministic, so a new lane can reuse a name the receipts already
 * record. Overwriting on a differing head would silently erase the earlier abandonment's audit
 * record — including the head that makes its branch recoverable — so that is a hard refusal naming
 * both heads: a human decides which record is real, because appending or timestamping would fork
 * the trail instead of settling it. An identical head is the idempotent retry of a stranding whose
 * removal failed, and an unreadable receipt cannot prove either case, so it refuses too.
 */
function refuseReceiptConflict(laneName: string, head: string, port: LaneStrandPort): void {
    const existing = port.readReceipt(laneName);
    if (existing === undefined) {
        return;
    }
    const prior = recordedReceiptHead(existing);
    if (prior === undefined) {
        fail(`strand receipt for ${laneName} exists but records no readable head; refusing to overwrite it`);
    }
    if (prior !== head) {
        fail(`strand receipt for ${laneName} already records head ${prior}; refusing to overwrite it for head ${head}`);
    }
}

/**
 * Create-only: the same head is the idempotent retry, any other head belongs to an earlier strand
 * of a reused lane name and is never moved.
 */
function preserveStrandedHead(ref: string, head: string, port: LaneStrandPort): void {
    const existing = port.readRef(ref);
    if (existing === head) {
        return;
    }
    if (existing !== undefined) {
        fail(`strand ref ${ref} already records head ${existing}; refusing to move it for head ${head}`);
    }
    port.createRef(ref, head);
}

/**
 * The receipted exit for lanes the strict gate can never prove: a branch whose head ownership is
 * unproven (late push), a closed pull request without a supersession receipt, a lane with no
 * branch at all. The strict gates stay untouched — this path is weaker by design, and the reason
 * the caller must supply is the price. Before anything is destroyed (the `pr:supersede` ordering),
 * the head is pinned under `strandRef(laneName)` and the reason, branch, head and ref are written
 * into a receipt under the primary root, so the abandonment is auditable and the tip — pushed or
 * not, on a branch or detached — stays reachable through that ref after the force-delete.
 */
export function strandLane(target: string, reason: string, port: LaneStrandPort): void {
    port.fetch();
    const lane = identifyStrandLane(target, port);
    const startedAbsent = folderIsAbsent(target);
    const authorLocked = lane.locked && lane.lockReason === AUTHOR_LOCK_REASON;
    if (!authorLocked) {
        port.lock(target);
    }
    let releaseOnFailure = !authorLocked;
    try {
        const initial = validateStrand(target, lane, port);
        const final = validateStrand(target, lane, port);
        if (JSON.stringify(initial) !== JSON.stringify(final)) {
            refuse('worktree authority changed during stranding');
        }
        const laneName = lane.customLane?.id ?? basename(target);
        refuseReceiptConflict(laneName, final.head, port);
        const ref = strandRef(laneName);
        preserveStrandedHead(ref, final.head, port);
        const receipt = `${JSON.stringify(
            {
                lane: laneName,
                path: target,
                branch: final.branch,
                head: final.head,
                ref,
                reason,
                strandedAt: new Date().toISOString(),
            },
            null,
            2
        )}\n`;
        port.writeReceipt(laneName, receipt);
        port.unlock(target);
        releaseOnFailure = false;
        try {
            if (lane.customLane !== undefined || startedAbsent || folderIsAbsent(target)) {
                assertLocalRemovalState(target, lane, port);
            }
            port.remove(target);
        } catch (error) {
            if (authorLocked) {
                restoreAuthorLock(target, lane, port);
            }
            throw error;
        }
        if (final.branch !== null) {
            port.deleteBranch(final.branch);
        }
        port.clearGuardFailure(laneName);
        port.log(`stranded ${laneName}; receipt in ${STRAND_RECEIPTS_DIR}/${laneName}.json, head kept at ${ref}`);
    } finally {
        if (releaseOnFailure) {
            port.unlock(target);
        }
    }
}
