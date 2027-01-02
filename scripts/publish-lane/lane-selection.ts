import { realpathSync } from 'node:fs';

import { readCustomLaneId } from '../customLanePath.ts';
import { AUTHOR_LOCK_REASON, removalLockPid } from '../githubAppIdentity.ts';
import {
    canonicalPath,
    containsPath,
    fail,
    isLaneBranch,
    nativeGitWorktreePath,
    parseLaneBranch,
} from '../prContract.ts';
import { executePullRequestReadyTransition } from '../pullRequestReadiness.ts';

import { objectStoreRewritesRefusal } from './authorship.ts';

import type { AuthorizedResolvedLane, PublishLanePort, PublishWorktree, ResolvedLane } from './contracts.ts';

export const NO_ISSUE_LANE_FAILURE =
    'not inside a locked author lane: pass its issue number or --lane with its absolute worktree root';

/**
 * A push target must be lock-shaped *and* branch-shaped. `lockReason` is only ever set on a locked
 * worktree, so it alone proves the lock; the branch prefix is the part that keeps a hand-locked
 * checkout on, say, `release/1.2` out of the issueless resolution path, where no issue argument
 * constrains the branch name.
 */
function authorLanes(worktrees: PublishWorktree[]): ResolvedLane[] {
    return worktrees.flatMap((worktree) => {
        const branch = worktree.branch;
        if (worktree.lockReason !== AUTHOR_LOCK_REASON || branch === undefined || !isLaneBranch(branch)) {
            return [];
        }
        return [{ path: worktree.path, branch, legacy: false }];
    });
}

export type LegacyLaneCandidate = { path: string; branch: string; lockReason: string | undefined };

/**
 * Worktrees whose branch predates the lane branch convention but are still lock-shaped (locked for
 * *some* reason). Structural shape alone proves nothing: a worktree locked for an unrelated purpose
 * (a collaboration session, say) looks identical at this stage. `resolveLegacyCandidate` below is
 * the only thing allowed to turn one of these into a resolved lane or a specific refusal — it
 * requires both an open pull request for the exact branch (the fact that migrates a stranded
 * pre-convention lane) and the correct lock (the fact that grants push authority); either alone falls
 * through to the ordinary "not a lane" refusal instead of misdirecting a worktree that was never an
 * author lane in the first place.
 *
 * `git worktree list` always lists the primary checkout first — `removeLane`'s `identifyLane` relies
 * on that same ordering to refuse removing it — so the primary root is excluded here too, the same
 * way and for the same reason: it can never be a genuine legacy lane, no matter what branch or lock
 * it carries.
 */
function legacyLaneCandidates(worktrees: PublishWorktree[]): LegacyLaneCandidate[] {
    const primaryRoot = worktrees[0]?.path;
    return worktrees.flatMap((worktree) => {
        const branch = worktree.branch;
        if (worktree.path === primaryRoot || branch === undefined || isLaneBranch(branch) || !worktree.locked) {
            return [];
        }
        return [{ path: worktree.path, branch, lockReason: worktree.lockReason }];
    });
}

/**
 * The migration remedy is only for a lock that names nobody: no reason at all, or `removeLane`'s own
 * `lane-remove:<pid>` marker, which records work in flight rather than an owner. Any other reason is
 * someone's claim on that worktree, and `legacyForeignLockMessage` handles it instead.
 */
function legacyLockMigrationMessage(candidate: LegacyLaneCandidate): string {
    const actual = candidate.lockReason ?? 'with no reason';
    return (
        `${candidate.branch} has an open pull request but ${candidate.path} is locked ${actual}, not ` +
        `${AUTHOR_LOCK_REASON}: only ${AUTHOR_LOCK_REASON} may publish. Migrate the lock, then retry: ` +
        `git worktree unlock ${candidate.path} && git worktree lock --reason ${AUTHOR_LOCK_REASON} ${candidate.path}`
    );
}

/**
 * The lock reason is the only ownership signal this gate has, so a refusal must never hand out the
 * command that overwrites it. An unrecognized `active:<someone>` is another owner working in that
 * worktree; relocking it as the author lane and rerunning would push a branch and rewrite a pull
 * request that belong to them. Name the holder and stop — the remedy is theirs to run, not this
 * caller's.
 */
function legacyForeignLockMessage(candidate: LegacyLaneCandidate, owner: string): string {
    return (
        `${candidate.branch} has an open pull request but ${candidate.path} is locked ${owner}, not ` +
        `${AUTHOR_LOCK_REASON}: only ${AUTHOR_LOCK_REASON} may publish, and that lock names its holder. ` +
        `Whoever holds ${owner} owns this worktree and its pull request; taking the lock here would ` +
        `push over their work. Ask them to publish it.`
    );
}

function legacyNoPullRequestMessage(candidate: LegacyLaneCandidate): string {
    return (
        `${candidate.branch} does not match the lane branch convention (<type>/[<issue>/]<slug>, or the legacy agent/ prefix) and has no open pull ` +
        `request: an off-convention branch may only publish once the repository already has an open pull ` +
        `request for that exact branch.`
    );
}

/**
 * The three outcomes a candidate can have, returned rather than thrown. `skip` means "this worktree
 * was never an author lane, try the next candidate"; `refuse` means "it is one, and here is exactly
 * why it may not publish". Returning them is what lets the resolution loop swallow precisely these
 * two verdicts and nothing else: `hasOpenPullRequest` reaches `gh`, where an expired token, a rate
 * limit, a missing binary, or unparseable output all throw, and every one of those means "could not
 * find out". An authorization gate has to stop on an unknown, not read it as `skip` and go push a
 * different lane.
 */
type LegacyResolution =
    { kind: 'skip' } | { kind: 'refuse'; message: string } | { kind: 'resolved'; lane: ResolvedLane };

/**
 * Applies the legacy-lane bound to one structural candidate: an open pull request for the exact
 * branch is what proves this off-convention worktree is a genuine (if stranded) author lane; the
 * correct lock is what proves it may push. Resolves when both hold; refuses with the specific,
 * actionable message the moment exactly one of the two holds (that is precisely the situation
 * callers need named); skips when neither holds, so the caller can fall back to the ordinary "not a
 * lane" refusal instead of explaining a worktree that was never an author lane.
 */
function resolveLegacyCandidate(
    candidate: LegacyLaneCandidate,
    hasOpenPullRequest: (branch: string) => boolean
): LegacyResolution {
    const correctLock = candidate.lockReason === AUTHOR_LOCK_REASON;
    const hasPullRequest = hasOpenPullRequest(candidate.branch);
    if (correctLock) {
        if (hasPullRequest) {
            return { kind: 'resolved', lane: { path: candidate.path, branch: candidate.branch, legacy: true } };
        }
        return { kind: 'refuse', message: legacyNoPullRequestMessage(candidate) };
    }
    if (!hasPullRequest) {
        return { kind: 'skip' };
    }
    const owner = candidate.lockReason;
    if (owner !== undefined && removalLockPid(owner) === undefined) {
        return { kind: 'refuse', message: legacyForeignLockMessage(candidate, owner) };
    }
    return { kind: 'refuse', message: legacyLockMigrationMessage(candidate) };
}

/**
 * The issue a lane branch carries, or `undefined` for an issueless lane or a name that is no lane
 * branch. `lane:open <issue>` is the only producer of the `<type>/<issue>/<slug>` shape (and of the
 * legacy `agent/<issue>/<slug>`), so the numeric middle segment records the issue the lane tracks;
 * `parseLaneBranch` reads nothing else, never a number inside a slug.
 */
export function laneIssueNumber(branch: string): number | undefined {
    return parseLaneBranch(branch)?.issue;
}

export function resolveAuthorLane(
    issue: number | undefined,
    worktrees: PublishWorktree[],
    cwd: string,
    resolveExisting: (path: string) => string = realpathSync,
    hasOpenPullRequest: (branch: string) => boolean = () => false
): ResolvedLane {
    const lanes = authorLanes(worktrees);
    if (issue === undefined) {
        const here = canonicalPath(cwd, resolveExisting);
        type Enclosing = { canonical: string; resolve: () => LegacyResolution };
        const conformingEnclosing: Enclosing[] = lanes.flatMap((lane) => {
            const canonical = canonicalPath(lane.path, resolveExisting);
            if (!containsPath(canonical, here)) {
                return [];
            }
            return [{ canonical, resolve: (): LegacyResolution => ({ kind: 'resolved', lane }) }];
        });
        const legacyEnclosing: Enclosing[] = legacyLaneCandidates(worktrees).flatMap((candidate) => {
            const canonical = canonicalPath(candidate.path, resolveExisting);
            if (!containsPath(canonical, here)) {
                return [];
            }
            return [{ canonical, resolve: () => resolveLegacyCandidate(candidate, hasOpenPullRequest) }];
        });
        // Depth is measured on the same canonical spellings containment used. Comparing the
        // recorded paths instead lets a symlinked outer lane out-rank the inner lane it contains.
        // Stable sort: ties keep conforming ahead of legacy, since conforming is spread first and a
        // strictly-greater compare never displaces an equal-length earlier entry — the same
        // tie-break the old single-candidate reduce produced.
        const byDescendingDepth = [...conformingEnclosing, ...legacyEnclosing].sort(
            (a, b) => b.canonical.length - a.canonical.length
        );
        // A legacy candidate can refuse (bad lock, or no open pull request) where a conforming lane
        // never does. An enclosing conforming lane may sit shallower than a broken legacy worktree
        // nested inside it — or, symmetrically, deeper; depth alone decides who is tried first — and
        // a valid lane the operator is standing in should not fail because an unrelated nested
        // worktree's problem is not theirs to fix right now. So a refusal is recorded and resolution
        // keeps trying shallower candidates. If nothing ever resolves, the first refusal seen (the
        // deepest candidate's, the one closest to `cwd`) is the most specific diagnostic available
        // and is raised instead of the generic "not inside a locked author lane" message.
        //
        // Only a *returned* refusal is absorbed here. Anything `resolve()` throws is an unknown —
        // `hasOpenPullRequest` reaches the network — and propagates untouched, because a gate that
        // could not find out must not answer "does not apply".
        let firstRefusal: string | undefined;
        for (const candidate of byDescendingDepth) {
            const outcome = candidate.resolve();
            if (outcome.kind === 'resolved') {
                return outcome.lane;
            }
            if (outcome.kind === 'refuse') {
                firstRefusal ??= outcome.message;
            }
        }
        if (firstRefusal !== undefined) {
            fail(firstRefusal);
        }
        return fail(`${cwd} is ${NO_ISSUE_LANE_FAILURE}`);
    }
    // Deliberately no legacy fallback here. An off-convention branch carries no issue of its own
    // (`laneIssueNumber` reads only a recognised lane branch), so nothing ties a passed issue number
    // to a *specific* legacy candidate. Resolving one anyway would let `pnpm lane:publish <any issue>`
    // pick up an unrelated stranded lane and stamp `Closes #<that issue>` on its pull request. A
    // legacy lane resolves only from an explicit lane-path selection with no issue argument — see
    // the `issue === undefined` branch above. The match is on the parsed issue segment, never on a
    // string prefix, so `fix/55730/x` and `fix/5573-x` cannot answer for issue 5573.
    const matches = lanes.filter((lane) => laneIssueNumber(lane.branch) === issue);
    if (matches.length !== 1) {
        return fail(`expected exactly one locked author lane for issue #${issue}`);
    }
    return matches[0]!;
}

export const DIRTY_LANE_FAILURE =
    'has uncommitted changes: commit them yourself with a conventional subject (type(scope): subject), then publish';

export const NO_LANE_SUBJECT_FAILURE =
    'carries no non-merge commit above origin/main: commit the lane work with a conventional subject (type(scope): subject) before publishing';

export function resolveAuthorizedLane(
    issue: number | undefined,
    port: PublishLanePort,
    authorization?: AuthorizedResolvedLane,
    validateLane?: (lane: ResolvedLane) => void
): { worktrees: PublishWorktree[]; lane: ResolvedLane; headSha: string; baseSha: string } {
    const worktrees = port.worktrees();
    const lane = resolveAuthorLane(
        issue,
        worktrees,
        port.cwd(),
        realpathSync,
        (branch) => port.existingOpenPullRequest(branch) !== undefined
    );
    validateLane?.(lane);
    if (
        authorization !== undefined &&
        (canonicalPath(lane.path, realpathSync) !== canonicalPath(authorization.lanePath, realpathSync) ||
            lane.branch !== authorization.branch ||
            lane.legacy !== authorization.legacy)
    ) {
        fail('publishing lane changed after its permission-scoped token was minted');
    }
    const currentHeadSha = port.headSha(lane.path);
    const headSha = authorization?.headSha ?? currentHeadSha;
    if (currentHeadSha !== headSha) {
        fail(`${lane.branch} HEAD changed after its permission-scoped token was minted`);
    }
    const currentBaseSha = port.baseSha();
    const baseSha = authorization?.baseSha ?? currentBaseSha;
    assertPublicationBase(lane.branch, headSha, baseSha, currentBaseSha, 'during authorization');
    return { worktrees, lane, headSha, baseSha };
}

export function assertPublicationBase(
    branch: string,
    head: string,
    expected: string,
    observed: string,
    phase: 'during authorization' | 'before the branch push' | 'after the remote branch step'
): void {
    if (observed !== expected) {
        const target = `${branch} at authorized head ${head}`;
        const recovery =
            phase === 'after the remote branch step'
                ? 'The branch step pushed or confirmed the exact head. This attempt stopped before label or pull request writes. Before rerunning, reconcile the remote source ref and exact PR state, head and base. Retain the evidence and stop on ambiguity or conflict.'
                : 'No remote publication write was attempted. Verify the same owned lane and head, then rerun the original protected pnpm lane:publish command from the protected primary.';
        fail(`GitHub main moved ${phase} for ${target}: expected ${expected}, observed ${observed}. ${recovery}`);
    }
}

export function readyLanePullRequest(
    issue: number | undefined,
    port: PublishLanePort,
    authorization?: AuthorizedResolvedLane
): number {
    if (port.readBranchPullRequests === undefined || port.markPullRequestReady === undefined) {
        fail('ready transition requires branch pull-request read and ready-mutation ports');
    }
    const { worktrees, lane, headSha, baseSha } = resolveAuthorizedLane(issue, port, authorization);
    // Validate any registered explicit-lane binding; its identifier no longer gates readiness.
    void readCustomLaneId(worktrees[0]?.path ?? lane.path, lane.path);
    return executePullRequestReadyTransition({
        lane,
        headSha,
        baseSha,
        port,
        dirtyFailureMessage: DIRTY_LANE_FAILURE,
        objectStoreRewritesMessage: objectStoreRewritesRefusal,
    });
}

export function parsePublishWorktrees(value: string): PublishWorktree[] {
    return value
        .split('\0\0')
        .filter((record) => record !== '')
        .map((record) => {
            const fields = record.split('\0');
            const worktree = fields.find((field) => field.startsWith('worktree '))?.slice('worktree '.length);
            if (worktree === undefined) {
                fail('git returned malformed worktree state');
            }
            const locked = fields.find((field) => field === 'locked' || field.startsWith('locked '));
            return {
                path: nativeGitWorktreePath(worktree),
                branch: fields.find((field) => field.startsWith('branch '))?.slice('branch refs/heads/'.length),
                locked: locked !== undefined,
                lockReason: locked?.slice('locked '.length) || undefined,
            };
        });
}
