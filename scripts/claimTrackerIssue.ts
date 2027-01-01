#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    ORCHESTRATOR_USER_NODE_ID,
    REQUIRED_REPOSITORY,
    assertTrustedExecutingBlob,
    authenticateOrchestratorSession,
    githubAuthorizationGitEnv,
    originMainBlob,
    parseJson,
    spawnCapture,
} from './githubAppIdentity.ts';
import {
    assertClaimableNativeState,
    readIssueNativeState,
    setIssueStatus,
    type Gh,
    type IssueNativeState,
} from './issueStatus.ts';
import {
    TRUSTED_GH_PATH_ENV,
    TRUSTED_GIT_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_PRIMARY_ROOT_ENV,
    fail,
} from './prContract.ts';
import { withRepositoryTrackerMutationLease } from './reconcileTrackerIssue.ts';

export type { Gh };

export const CLAIM_USAGE = 'usage: pnpm issue:claim <issue-number>';

export type ClaimArgs = {
    help: boolean;
    issue?: number;
};

export function parseClaimArgs(args: string[]): ClaimArgs {
    if (args[0] === '--help') {
        if (args.length !== 1) {
            fail('--help takes no other arguments');
        }
        return { help: true };
    }
    const issue = Number(args[0]);
    if (args.length !== 1 || !Number.isSafeInteger(issue) || issue <= 0) {
        fail(CLAIM_USAGE);
    }
    return { help: false, issue };
}

const UUID_PATTERN_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const TOKEN_PATTERN = new RegExp(`^${UUID_PATTERN_SOURCE}$`);
const CLAIM_LINE_PATTERN = new RegExp(
    `^Claimed by pnpm issue:claim \\(sourdaw-claim:(v1|v2):(${UUID_PATTERN_SOURCE})\\)\\.$`
);
const RELEASE_LINE_PATTERN = new RegExp(
    `^Released by pnpm issue:release \\(sourdaw-release:v1:(${UUID_PATTERN_SOURCE})\\)\\.$`
);

export type ClaimCommentVersion = 'v1' | 'v2';

export type ParsedClaimComment = {
    token: string;
    version: ClaimCommentVersion;
    released: boolean;
    commentId?: number;
};

export type ClaimToken = {
    commentId: number;
    token: string;
    version: ClaimCommentVersion;
    released: boolean;
    url: string | undefined;
};

export function isValidClaimToken(token: string): boolean {
    return TOKEN_PATTERN.test(token);
}

function assertValidToken(token: string): void {
    if (!isValidClaimToken(token)) {
        fail(`invalid claim token "${token}"; expected a lowercase UUID`);
    }
}

/**
 * The tracker comment grammar: a claim line names a token and its version; an explicit release line
 * names the same token. Only these exact bodies are claims, so a quotation, an edited comment or
 * stray text never competes in the election.
 */
export function parseClaimComment(body: string): ParsedClaimComment | undefined {
    const lines = body.split('\n');
    if (lines.length !== 1 && lines.length !== 2) {
        return undefined;
    }
    const claimLine = CLAIM_LINE_PATTERN.exec(lines[0] ?? '');
    if (claimLine === null) {
        return undefined;
    }
    const version = claimLine[1] === 'v1' ? 'v1' : 'v2';
    const token = claimLine[2] ?? '';
    if (lines.length === 1) {
        return { token, version, released: false };
    }
    const releaseLine = RELEASE_LINE_PATTERN.exec(lines[1] ?? '');
    if (releaseLine === null || releaseLine[1] !== token) {
        return undefined;
    }
    return { token, version, released: true };
}

export function claimCommentBody(token: string, version: ClaimCommentVersion = 'v2'): string {
    assertValidToken(token);
    if (version !== 'v1' && version !== 'v2') {
        fail(`unsupported claim comment version "${String(version)}"`);
    }
    return `Claimed by pnpm issue:claim (sourdaw-claim:${version}:${token}).`;
}

/** A new claim always writes the v2 claim line; v1 stays recognized only while reading. */
export function claimTokenBody(token: string): string {
    return claimCommentBody(token, 'v2');
}

export function releaseCommentLine(token: string): string {
    assertValidToken(token);
    return `Released by pnpm issue:release (sourdaw-release:v1:${token}).`;
}

export function releasedClaimBody(claim: { token: string; version: ClaimCommentVersion }): string {
    return `${claimCommentBody(claim.token, claim.version)}\n${releaseCommentLine(claim.token)}`;
}

export function postClaimTokenArgs(issue: number, token: string): string[] {
    return [
        'api',
        '-X',
        'POST',
        `repos/${REQUIRED_REPOSITORY}/issues/${issue}/comments`,
        '-f',
        `body=${claimTokenBody(token)}`,
    ];
}

export function issueTimelineArgs(issue: number): string[] {
    return ['api', '--paginate', '--slurp', `repos/${REQUIRED_REPOSITORY}/issues/${issue}/timeline?per_page=100`];
}

export function deleteClaimTokenArgs(commentId: number): string[] {
    return ['api', '-X', 'DELETE', `repos/${REQUIRED_REPOSITORY}/issues/comments/${commentId}`];
}

export type TimelineEntry = {
    event?: unknown;
    id?: unknown;
    body?: unknown;
    html_url?: unknown;
    created_at?: unknown;
    updated_at?: unknown;
    actor?: { node_id?: unknown } | null;
    user?: { node_id?: unknown } | null;
    label?: { name?: unknown } | null;
};

function isTimelinePage(page: unknown): page is unknown[] {
    return Array.isArray(page);
}

function isTimelineEntry(entry: unknown): entry is TimelineEntry {
    return typeof entry === 'object' && entry !== null;
}

function timelineEntries(pages: unknown, issue: number): TimelineEntry[] {
    if (!Array.isArray(pages) || !pages.every(isTimelinePage)) {
        fail(`issue #${issue} timeline returned malformed data`);
    }
    const entries = pages.flat();
    if (!entries.every(isTimelineEntry)) {
        fail(`issue #${issue} timeline returned malformed data`);
    }
    return entries;
}

function claimCommentFromEntry(entry: TimelineEntry): ClaimToken | undefined {
    if (entry.event !== 'commented' || entry.user?.node_id !== ORCHESTRATOR_USER_NODE_ID) {
        return undefined;
    }
    if (typeof entry.id !== 'number' || !Number.isSafeInteger(entry.id)) {
        return undefined;
    }
    const parsed = typeof entry.body === 'string' ? parseClaimComment(entry.body) : undefined;
    if (parsed === undefined) {
        return undefined;
    }
    return {
        commentId: entry.id,
        token: parsed.token,
        version: parsed.version,
        released: parsed.released,
        url: typeof entry.html_url === 'string' ? entry.html_url : undefined,
    };
}

/** Every well-formed claim comment the verified operator wrote, released or not, in comment id order. */
export function operatorClaimComments(entries: TimelineEntry[]): ClaimToken[] {
    return entries
        .flatMap((entry) => {
            const comment = claimCommentFromEntry(entry);
            return comment === undefined ? [] : [comment];
        })
        .sort((left, right) => left.commentId - right.commentId);
}

const LEGACY_ACTIVE_STATUS_LABEL = 'status:active';

/**
 * Operator claim comments that still belong to the current claim epoch, released or not, in comment
 * id order.
 *
 * A close/reopen resets every claim. A legacy v1 claim also leaves the epoch when status:active was
 * removed, because that label removal was the only release a v1 claim ever had. The legacy label
 * edge deliberately does not touch v2: a later label edit is not the release of a v2 claim.
 */
export function currentEpochClaimComments(entries: TimelineEntry[]): ClaimToken[] {
    let lifecycleBoundary = -1;
    let legacyLabelBoundary = -1;
    for (const [index, entry] of entries.entries()) {
        if (entry.event === 'closed' || entry.event === 'reopened') {
            lifecycleBoundary = index;
        }
        if (entry.event === 'unlabeled' && entry.label?.name === LEGACY_ACTIVE_STATUS_LABEL) {
            legacyLabelBoundary = index;
        }
    }
    return entries
        .flatMap((entry, index) => {
            const comment = claimCommentFromEntry(entry);
            if (comment === undefined) {
                return [];
            }
            if (index <= lifecycleBoundary) {
                return [];
            }
            if (comment.version === 'v1' && index <= legacyLabelBoundary) {
                return [];
            }
            return [comment];
        })
        .sort((left, right) => left.commentId - right.commentId);
}

/** Active (unreleased) claims in the current epoch, in comment id order. */
export function activeClaimTokens(entries: TimelineEntry[]): ClaimToken[] {
    return currentEpochClaimComments(entries).filter((claim) => !claim.released);
}

/**
 * The timeline pages by position (`page` and `per_page`, its only documented paging parameters),
 * and gh fetches each page as a separate request. Deleting an entry on a page already fetched
 * shifts every later entry one slot earlier, so the entry at the next page boundary lands on a page
 * already read and that read skips it: a rival token can vanish from one read. The deleted entry is
 * in that read and in no read that starts after the deletion, so a read that skipped an entry never
 * equals the next read. Two consecutive reads that agree entry for entry therefore prove the
 * earlier one skipped nothing. Appended entries only push later entries back, which repeats an entry
 * instead of skipping one. A timeline that keeps changing refuses after a bounded number of reads
 * rather than deciding from a read it cannot trust.
 */
const TIMELINE_READ_LIMIT = 4;

function readTimeline(issue: number, gh: Gh): TimelineEntry[] {
    return timelineEntries(parseJson<unknown>(gh(issueTimelineArgs(issue)), `issue #${issue} timeline`), issue);
}

export function readSettledTimeline(issue: number, gh: Gh): TimelineEntry[] {
    let previous = readTimeline(issue, gh);
    for (let read = 2; read <= TIMELINE_READ_LIMIT; read += 1) {
        const current = readTimeline(issue, gh);
        if (JSON.stringify(current) === JSON.stringify(previous)) {
            return current;
        }
        previous = current;
    }
    return fail(
        `issue #${issue} timeline changed between every two consecutive reads of ${TIMELINE_READ_LIMIT}; ` +
            'no native status was changed'
    );
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function describeClaim(claim: ClaimToken): string {
    return claim.url ?? `comment ${claim.commentId}`;
}

function postClaimToken(issue: number, token: string, gh: Gh): number {
    const comment = parseJson<{ id?: unknown }>(gh(postClaimTokenArgs(issue, token)), `issue #${issue} claim comment`);
    if (typeof comment.id !== 'number' || !Number.isSafeInteger(comment.id)) {
        fail(`issue #${issue} claim comment returned malformed data`);
    }
    return comment.id;
}

/**
 * Withdrawing a comment that has not won is always safe: removing it can only make another claimer's
 * view less crowded before it reads, never add a second winner. A winner never withdraws.
 */
function withdrawOwnClaimComment(commentId: number, gh: Gh, cause: unknown): never {
    try {
        gh(deleteClaimTokenArgs(commentId));
    } catch (error) {
        fail(`${errorMessage(cause)}; withdrawing claim comment ${commentId} also failed: ${errorMessage(error)}`);
    }
    throw cause;
}

function assertClaimWon(issue: number, token: string, gh: Gh): void {
    const claims = activeClaimTokens(readSettledTimeline(issue, gh));
    const own = claims.find((claim) => claim.token === token);
    const others = claims.filter((claim) => claim.token !== token);
    if (own === undefined) {
        const named = others.length > 0 ? `; other active claims: ${others.map(describeClaim).join(', ')}` : '';
        fail(
            `issue #${issue} claim comment was not observed on the timeline; ` +
                `this claim withdrew its comment and set no native status${named}`
        );
    }
    if (others.length > 0) {
        fail(
            `issue #${issue} was claimed concurrently by ${others.map(describeClaim).join(', ')}; ` +
                'this claim withdrew its comment and set no native status'
        );
    }
}

function recoveryText(issue: number, token: string): string {
    return `pnpm issue:release ${issue} --claim ${token}`;
}

function describeReadBack(state: IssueNativeState): string {
    if (state.state !== 'OPEN') {
        return `issue state ${state.state}`;
    }
    if (state.status.kind === 'unset') {
        return 'no native status';
    }
    if (state.status.kind === 'unrecognized') {
        return `unrecognized native status "${state.status.name}"`;
    }
    return `"${state.status.name}"`;
}

export function claimTrackerIssue(
    issue: number,
    gh: Gh,
    log: (message: string) => void,
    token: string = randomUUID()
): void {
    assertValidToken(token);

    let initial: IssueNativeState;
    try {
        initial = readIssueNativeState(issue, gh);
    } catch (error) {
        fail(
            `issue #${issue} initial native read failed: ${errorMessage(error)}; ` +
                'this invocation did not post a claim comment or update native status; ' +
                `retry pnpm issue:claim ${issue} only after verifying access and custody`
        );
    }
    assertClaimableNativeState(issue, initial);

    const commentId = postClaimToken(issue, token, gh);
    try {
        assertClaimWon(issue, token, gh);
    } catch (error) {
        withdrawOwnClaimComment(commentId, gh, error);
    }

    let recheck: IssueNativeState;
    try {
        recheck = readIssueNativeState(issue, gh);
        assertClaimableNativeState(issue, recheck);
    } catch (error) {
        withdrawOwnClaimComment(commentId, gh, error);
    }

    try {
        assertClaimWon(issue, token, gh);
    } catch (error) {
        withdrawOwnClaimComment(commentId, gh, error);
    }

    try {
        setIssueStatus(gh, recheck, 'In progress');
        const confirmed = readIssueNativeState(issue, gh);
        if (
            confirmed.state !== 'OPEN' ||
            confirmed.status.kind !== 'workflow' ||
            confirmed.status.name !== 'In progress'
        ) {
            fail(`issue #${issue} native status read back as ${describeReadBack(confirmed)}; expected "In progress"`);
        }
    } catch (error) {
        fail(
            `issue #${issue} is claimed: claim comment ${commentId} stays on the issue, but native status ` +
                `"In progress" was not confirmed (${errorMessage(error)}); recover with ${recoveryText(issue, token)}`
        );
    }
    assertSoleActiveClaimAfterWrite(issue, token, commentId, gh);
    log(`issue #${issue}: claim comment ${commentId} won; native status set to In progress`);
}

function assertSoleActiveClaimAfterWrite(issue: number, token: string, commentId: number, gh: Gh): void {
    let claims: ClaimToken[];
    try {
        claims = activeClaimTokens(readSettledTimeline(issue, gh));
    } catch (error) {
        fail(
            `issue #${issue} native status is "In progress" after the write, but the active claim could not be ` +
                `reconfirmed (${errorMessage(error)}); the claim epoch may have been reset and manual repair is required`
        );
    }
    if (claims.length === 1 && claims[0]?.token === token) {
        return;
    }
    const active =
        claims.length === 0
            ? 'no active claim comments remain'
            : `active claims: ${claims.map(describeClaim).join(', ')}`;
    fail(
        `issue #${issue} native status is "In progress" after the write, but claim comment ${commentId} is no longer ` +
            `the sole active claim (${active}); the claim epoch was reset during the claim and manual repair is required`
    );
}

export type TrustedClaimRuntime = {
    primaryRoot: string;
    gitPath: string;
    ghPath: string;
    originCommit: string;
};

export function trustedClaimRuntime(
    env: NodeJS.ProcessEnv = process.env,
    command: 'issue:claim' | 'issue:release' | 'issue:migrate-status' | 'issue:handback' = 'issue:claim'
): TrustedClaimRuntime {
    const primaryRoot = env[TRUSTED_PRIMARY_ROOT_ENV];
    const gitPath = env[TRUSTED_GIT_PATH_ENV];
    const ghPath = env[TRUSTED_GH_PATH_ENV];
    const originCommit = env[TRUSTED_ORIGIN_COMMIT_ENV];
    if (
        primaryRoot === undefined ||
        gitPath === undefined ||
        ghPath === undefined ||
        originCommit === undefined ||
        !isAbsolute(primaryRoot) ||
        !isAbsolute(gitPath) ||
        !isAbsolute(ghPath) ||
        !/^[0-9a-f]{40,64}$/.test(originCommit)
    ) {
        fail(`${command} must run through the protected primary checkout launcher`);
    }
    return { primaryRoot, gitPath, ghPath, originCommit };
}

/**
 * The runner-side half of the launcher trust boundary, matching lane:publish and lane:sync-parent:
 * the working directory must be the trusted primary root itself — `git rev-parse --git-common-dir`
 * resolves to the primary from every linked lane worktree, so it cannot prove where the executing
 * file lives — and when origin/main carries this script, the executing source must be that blob, so
 * a mutated copy never reaches the operator credential. A script origin/main does not carry yet
 * skips the blob comparison exactly as the siblings do.
 */
export function assertTrustedClaimLauncherBinding(input: {
    resolvedCwd: string;
    resolvedPrimaryRoot: string;
    executingFile: string;
    executingSource: string;
    originSource: string | undefined;
}): void {
    if (input.resolvedCwd !== input.resolvedPrimaryRoot) {
        fail('issue:claim must be launched from the protected primary checkout');
    }
    assertTrustedExecutingBlob(
        'scripts/claimTrackerIssue.ts',
        input.executingFile,
        input.originSource,
        input.executingSource
    );
}

export type ClaimAuthentication = { session: { env: NodeJS.ProcessEnv; dispose: () => void } };

export type ClaimCliDeps = {
    authenticate: () => ClaimAuthentication;
    bindLauncher: () => void;
    createGh: (session: ClaimAuthentication['session']) => Gh;
    log: (message: string) => void;
    withLease: (operation: () => void) => void;
};

export type ClaimLauncherBindingIo = {
    realpath: (path: string) => string;
    readFile: (path: string) => string;
    authorizationEnv: () => NodeJS.ProcessEnv;
    originMainBlob: typeof originMainBlob;
    assertBinding: typeof assertTrustedClaimLauncherBinding;
};

const productionClaimLauncherBindingIo: ClaimLauncherBindingIo = {
    realpath: realpathSync,
    readFile: (path) => readFileSync(path, 'utf8'),
    authorizationEnv: githubAuthorizationGitEnv,
    originMainBlob,
    assertBinding: assertTrustedClaimLauncherBinding,
};

export function bindClaimLauncher(
    runtime: TrustedClaimRuntime,
    io: ClaimLauncherBindingIo = productionClaimLauncherBindingIo
): void {
    const executingFile = fileURLToPath(import.meta.url);
    io.assertBinding({
        resolvedCwd: io.realpath(process.cwd()),
        resolvedPrimaryRoot: io.realpath(runtime.primaryRoot),
        executingFile,
        executingSource: io.readFile(executingFile),
        originSource: io.originMainBlob(
            'scripts/claimTrackerIssue.ts',
            process.cwd(),
            io.authorizationEnv(),
            runtime.gitPath,
            runtime.originCommit
        ),
    });
}

function realClaimCliDeps(runtime: TrustedClaimRuntime): ClaimCliDeps {
    return {
        authenticate: () => authenticateOrchestratorSession(),
        bindLauncher: () => bindClaimLauncher(runtime),
        createGh: (session) => (ghArgs) => spawnCapture('gh', ghArgs, { cwd: runtime.primaryRoot, env: session.env }),
        log: (message) => console.log(message),
        withLease: (operation) => withRepositoryTrackerMutationLease(runtime.primaryRoot, operation),
    };
}

export function runClaimTrackerIssueCli(args: string[], deps?: ClaimCliDeps): Promise<number> {
    // The executor runs synchronously, so a refusal still rejects rather than throws.
    return new Promise((resolve) => {
        resolve(claimTrackerIssueFromCli(args, deps));
    });
}

function claimTrackerIssueFromCli(args: string[], deps?: ClaimCliDeps): number {
    const parsed = parseClaimArgs(args);
    if (parsed.help) {
        console.log(`Usage: ${CLAIM_USAGE.slice('usage: '.length)}`);
        return 0;
    }
    if (parsed.issue === undefined) {
        fail(CLAIM_USAGE);
    }
    // Resolved after the help branch so `--help` answers without the launcher environment.
    const wired = deps ?? realClaimCliDeps(trustedClaimRuntime());
    wired.bindLauncher();
    const auth = wired.authenticate();
    try {
        const issue = parsed.issue;
        const operation = () => claimTrackerIssue(issue, wired.createGh(auth.session), wired.log);
        wired.withLease(operation);
        return 0;
    } finally {
        auth.session.dispose();
    }
}
