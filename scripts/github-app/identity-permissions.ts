import { fail } from '../prContract.ts';

export const AUTHOR_BOT_NODE_ID = 'BOT_kgDOEv71mA';
export const REVIEWER_BOT_NODE_ID = 'BOT_kgDOEv74EA';
export const ORCHESTRATOR_USER_NODE_ID = 'MDQ6VXNlcjg5NzgyNzA=';

/**
 * The author bot's git commit identity, as `lane:open` stamps it into lane worktrees. GitHub
 * attributes `users.noreply.github.com` commits by the numeric database id before the `+`, so a
 * login rename keeps every commit attributed to this App while only the display name drifts until
 * this constant is updated — verified against squash commits on `origin/main` authored by both the
 * current slug and the pre-rename slug `jcosta33-author[bot]`, which share database id 318698904.
 * `lane:open` runs offline by design, so the login here is a constant, not an API read.
 */
export const AUTHOR_BOT_DATABASE_ID = 318698904;
export const AUTHOR_BOT_COMMIT_LOGIN = 'hplovecraft208';
export const AUTHOR_BOT_COMMIT_NAME = `${AUTHOR_BOT_COMMIT_LOGIN}[bot]`;
export const AUTHOR_BOT_COMMIT_EMAIL = `${AUTHOR_BOT_DATABASE_ID}+${AUTHOR_BOT_COMMIT_NAME}@users.noreply.github.com`;

export function isOrchestratorUserNodeId(nodeId: string | undefined | null): boolean {
    return nodeId === ORCHESTRATOR_USER_NODE_ID;
}

export function isHistoricalMergerActor(
    nodeId: string | undefined | null,
    actorType: string | undefined | null
): boolean {
    return (
        (actorType === 'Bot' && isAuthorBotNodeId(nodeId)) || (actorType === 'User' && isOrchestratorUserNodeId(nodeId))
    );
}

export function isReviewerBotNodeId(nodeId: string | undefined | null): boolean {
    return nodeId === REVIEWER_BOT_NODE_ID;
}
export function isAuthorBotNodeId(nodeId: string | undefined | null): boolean {
    return nodeId === AUTHOR_BOT_NODE_ID;
}
export const REQUIRED_REPOSITORY = 'jcosta33/sourdaw';
/**
 * The one branch a pull request may target. `lane:publish` opens every pull request against it and
 * `deliver` merges into nothing else, so a base that is not this branch is a retarget the delivery
 * scripts did not make.
 */
export const REQUIRED_BASE_BRANCH = 'main';
export const GITHUB_HTTPS_REMOTE = `https://github.com/${REQUIRED_REPOSITORY}.git`;
export function githubAuthenticatedRemote(token: string): string {
    return `https://x-access-token:${token}@github.com/${REQUIRED_REPOSITORY}.git`;
}
export const AUTHOR_LOCK_REASON = 'active:sourdaw-author';

/**
 * `removeLane` locks a lane `lane-remove:<pid>` for the length of a removal, so that reason records
 * work in flight rather than an owner. It and `AUTHOR_LOCK_REASON` are the only lock reasons lane
 * tooling writes, and both readers of the marker share this one definition: `removeLane` asks
 * whether the pid is still alive, `publishLane` only needs to know the lock names nobody. A pid that
 * is not a safe positive integer is not this marker, so it is treated as an unrecognized reason
 * rather than handed on as a number no caller can act on.
 */
export function removalLockPid(lockReason: string | undefined): number | undefined {
    const captured = /^lane-remove:(\d+)$/.exec(lockReason ?? '')?.[1];
    if (captured === undefined) {
        return undefined;
    }
    const pid = Number(captured);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

export const CLEANUP_MINT_PERMISSIONS = {
    contents: 'read',
    pull_requests: 'read',
    issues: 'read',
} as const;

export const AUTHOR_MINT_PERMISSIONS = {
    contents: 'write',
    pull_requests: 'write',
} as const;

/**
 * Publishing asserts pull-request metadata — `gh label create` and `gh pr edit --add-label`/
 * `--milestone` — which needs issues write on top of the ordinary author scope. Publishing keeps
 * its own sets so no other author command's token is broadened.
 */
export const PUBLISH_AUTHOR_MINT_PERMISSIONS = {
    ...AUTHOR_MINT_PERMISSIONS,
    issues: 'write',
} as const;

export const PUBLISH_AUTHOR_WORKFLOW_MINT_PERMISSIONS = {
    ...PUBLISH_AUTHOR_MINT_PERMISSIONS,
    workflows: 'write',
} as const;

/**
 * Delivery merges through the author App, and GitHub refuses an API merge whose committed diff
 * touches `.github/workflows/` unless the merging token carries workflows write (first proven on
 * #5136). Delivery keeps its own set so only a merge whose diff classifies as workflow-scoped
 * mints it, and no publish-scoped issues write rides along.
 */
export const DELIVER_AUTHOR_WORKFLOW_MINT_PERMISSIONS = {
    ...AUTHOR_MINT_PERMISSIONS,
    workflows: 'write',
} as const;

export const TRACKER_AUTHOR_MINT_PERMISSIONS = {
    issues: 'write',
} as const;

export const REVIEWER_MINT_PERMISSIONS = {
    contents: 'read',
    pull_requests: 'write',
} as const;

/**
 * `resolveReviewThread` is gated on repository write access, so thread resolution needs contents
 * write while review publication stays at read. Confirm keeps its own set so no other reviewer
 * command's token is broadened.
 */
export const CONFIRM_REVIEWER_MINT_PERMISSIONS = {
    contents: 'write',
    pull_requests: 'write',
} as const;

/**
 * Posting a commit status is gated on the `statuses` permission, which neither reviewer set above
 * carries: the publication mint is read-only on contents, and confirm's contents write buys thread
 * resolution, not statuses. The shadow status keeps its own set so no other reviewer command's token
 * is broadened.
 */
export const SHADOW_REVIEWER_MINT_PERMISSIONS = {
    contents: 'read',
    pull_requests: 'write',
    statuses: 'write',
} as const;

export type Role = 'author' | 'reviewer';

export type MintPermissions = {
    actions?: 'write';
    contents?: 'read' | 'write';
    pull_requests?: 'read' | 'write';
    issues?: 'read' | 'write';
    workflows?: 'write';
    statuses?: 'write';
};

export function assertRequiredRepository(nameWithOwner: string): void {
    if (nameWithOwner !== REQUIRED_REPOSITORY) {
        fail(`refusing to operate on ${nameWithOwner}; expected ${REQUIRED_REPOSITORY}`);
    }
}
