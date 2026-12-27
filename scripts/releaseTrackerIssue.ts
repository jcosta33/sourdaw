#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
    activeClaimTokens,
    isValidClaimToken,
    operatorClaimComments,
    parseClaimComment,
    readSettledTimeline,
    releasedClaimBody,
    trustedClaimRuntime,
    type ClaimAuthentication,
    type ClaimToken,
    type Gh,
    type TimelineEntry,
} from './claimTrackerIssue.ts';
import {
    REQUIRED_REPOSITORY,
    assertTrustedExecutingBlob,
    authenticateOrchestratorSession,
    githubAuthorizationGitEnv,
    originMainBlob,
    spawnCapture,
} from './githubAppIdentity.ts';
import { readIssueNativeState, setIssueStatus, type IssueNativeState, type IssueNativeStatus } from './issueStatus.ts';
import { fail } from './prContract.ts';
import { withRepositoryTrackerMutationLease } from './reconcileTrackerIssue.ts';

export const RELEASE_USAGE = 'usage: pnpm issue:release <issue-number> --claim <uuid>';

export type ReleaseArgs = {
    help: boolean;
    issue?: number;
    claim?: string;
};

export function parseReleaseArgs(args: string[]): ReleaseArgs {
    if (args[0] === '--help') {
        if (args.length !== 1) {
            fail('--help takes no other arguments');
        }
        return { help: true };
    }
    const issue = Number(args[0]);
    const claim = args[2];
    if (
        args.length !== 3 ||
        args[1] !== '--claim' ||
        claim === undefined ||
        !isValidClaimToken(claim) ||
        !Number.isSafeInteger(issue) ||
        issue <= 0
    ) {
        fail(RELEASE_USAGE);
    }
    return { help: false, issue, claim };
}

export function patchClaimCommentArgs(commentId: number, body: string): string[] {
    return ['api', '-X', 'PATCH', `repos/${REQUIRED_REPOSITORY}/issues/comments/${commentId}`, '-f', `body=${body}`];
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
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

function assertReleased(entries: TimelineEntry[], commentId: number, token: string): void {
    const entry = entries.find((candidate) => candidate.event === 'commented' && candidate.id === commentId);
    const parsed = typeof entry?.body === 'string' ? parseClaimComment(entry.body) : undefined;
    if (parsed === undefined || !parsed.released || parsed.token !== token) {
        fail(`claim comment ${commentId} was not observed as released after its edit; native status was not changed`);
    }
    if (activeClaimTokens(entries).length > 0) {
        fail(`active claim comments remained after releasing comment ${commentId}; native status was not changed`);
    }
}

function completeRelease(
    issue: number,
    state: IssueNativeState,
    token: string,
    commentId: number,
    gh: Gh,
    log: (message: string) => void
): void {
    if (state.status.kind !== 'workflow' || state.status.name !== 'Todo') {
        let readback: IssueNativeState | undefined;
        let todoMutationReturned = false;
        try {
            setIssueStatus(gh, state, 'Todo');
            todoMutationReturned = true;
            readback = readIssueNativeState(issue, gh);
            if (readback.state !== 'OPEN' || readback.status.kind !== 'workflow' || readback.status.name !== 'Todo') {
                fail(`native status read back as ${describeReadBack(readback)}; expected "Todo"`);
            }
        } catch (error) {
            const preStateBacklog = state.status.kind === 'workflow' && state.status.name === 'Backlog';
            const readbackBacklog =
                readback !== undefined && readback.status.kind === 'workflow' && readback.status.name === 'Backlog';
            if (readbackBacklog) {
                fail(
                    `issue #${issue} claim comment ${commentId} is released while native status is Backlog; ` +
                        `the Todo write was not confirmed (${errorMessage(error)}); a released-claim Backlog state ` +
                        'is treated like a handback outcome and rerun refuses; repair the native status with ' +
                        'operator or migration action'
                );
            }
            if (readback === undefined && !todoMutationReturned && preStateBacklog) {
                fail(
                    `issue #${issue} claim comment ${commentId} is released while native status remains Backlog; ` +
                        `the Todo write was not confirmed (${errorMessage(error)}); a released-claim Backlog state ` +
                        'is treated like a handback outcome and rerun refuses; repair the native status with ' +
                        'operator or migration action'
                );
            }
            fail(
                `issue #${issue} claim comment ${commentId} is released, but native status "Todo" was not confirmed ` +
                    `(${errorMessage(error)}); rerun pnpm issue:release ${issue} --claim ${token}`
            );
        }
    }
    log(`issue #${issue}: released claim comment ${commentId}; native status Todo`);
}

function assertReleaseDestination(issue: number, status: IssueNativeStatus): void {
    if (status.kind === 'workflow' && status.name === 'Backlog') {
        fail(
            `issue #${issue} claim comment is already released and native status is Backlog; ` +
                'that is a handback outcome and release does not move it'
        );
    }
}

function releaseActiveClaim(
    issue: number,
    state: IssueNativeState,
    claim: ClaimToken,
    gh: Gh,
    log: (message: string) => void
): void {
    gh(patchClaimCommentArgs(claim.commentId, releasedClaimBody({ token: claim.token, version: claim.version })));
    assertReleased(readSettledTimeline(issue, gh), claim.commentId, claim.token);
    completeRelease(issue, state, claim.token, claim.commentId, gh, log);
}

export function releaseTrackerIssue(issue: number, claimToken: string, gh: Gh, log: (message: string) => void): void {
    if (!isValidClaimToken(claimToken)) {
        fail(`invalid claim token "${claimToken}"; expected a lowercase UUID`);
    }
    const state = readIssueNativeState(issue, gh);
    if (state.state !== 'OPEN') {
        fail(`issue #${issue} is closed; release does not edit a closed issue`);
    }
    if (state.status.kind === 'unrecognized') {
        fail(
            `issue #${issue} native status "${state.status.name}" is not a recognized workflow status; ` +
                'refusing to release'
        );
    }
    const entries = readSettledTimeline(issue, gh);
    const active = activeClaimTokens(entries);
    if (active.length === 1 && active[0] !== undefined) {
        const claim = active[0];
        if (claim.token !== claimToken) {
            fail(
                `issue #${issue} has an active claim comment for a different token; ` +
                    `nothing was changed; use its token with --claim`
            );
        }
        releaseActiveClaim(issue, state, claim, gh, log);
        return;
    }
    if (active.length > 1) {
        fail(
            `issue #${issue} has ${active.length} active claim comments; refusing to release until exactly one remains`
        );
    }
    const releasedClaims = operatorClaimComments(entries).filter(
        (claim) => claim.released && claim.token === claimToken
    );
    if (releasedClaims.length === 0) {
        fail(`issue #${issue} has no active claim comment for ${claimToken}; nothing was changed`);
    }
    if (releasedClaims.length > 1) {
        fail(`issue #${issue} has more than one released claim comment for ${claimToken}; refusing to guess`);
    }
    const releasedClaim = releasedClaims[0];
    if (releasedClaim === undefined) {
        fail(`issue #${issue} has no active claim comment for ${claimToken}; nothing was changed`);
    }
    assertReleaseDestination(issue, state.status);
    completeRelease(issue, state, claimToken, releasedClaim.commentId, gh, log);
}

export function assertTrustedReleaseLauncherBinding(input: {
    resolvedCwd: string;
    resolvedPrimaryRoot: string;
    executingFile: string;
    executingSource: string;
    originSource: string | undefined;
}): void {
    if (input.resolvedCwd !== input.resolvedPrimaryRoot) {
        fail('issue:release must be launched from the protected primary checkout');
    }
    assertTrustedExecutingBlob(
        'scripts/releaseTrackerIssue.ts',
        input.executingFile,
        input.originSource,
        input.executingSource
    );
}

export type ReleaseCliDeps = {
    authenticate: () => ClaimAuthentication;
    bindLauncher: () => void;
    createGh: (session: ClaimAuthentication['session']) => Gh;
    log: (message: string) => void;
    withLease: (operation: () => void) => void;
};

function realReleaseCliDeps(runtime: ReturnType<typeof trustedClaimRuntime>): ReleaseCliDeps {
    const executingFile = fileURLToPath(import.meta.url);
    return {
        authenticate: () => authenticateOrchestratorSession(),
        bindLauncher: () =>
            assertTrustedReleaseLauncherBinding({
                resolvedCwd: realpathSync(process.cwd()),
                resolvedPrimaryRoot: realpathSync(runtime.primaryRoot),
                executingFile,
                executingSource: readFileSync(executingFile, 'utf8'),
                originSource: originMainBlob(
                    'scripts/releaseTrackerIssue.ts',
                    process.cwd(),
                    githubAuthorizationGitEnv(),
                    runtime.gitPath,
                    runtime.originCommit
                ),
            }),
        createGh: (session) => (ghArgs) => spawnCapture('gh', ghArgs, { cwd: runtime.primaryRoot, env: session.env }),
        log: (message) => console.log(message),
        withLease: (operation) => withRepositoryTrackerMutationLease(runtime.primaryRoot, operation),
    };
}

export function runReleaseTrackerIssueCli(args: string[], deps?: ReleaseCliDeps): Promise<number> {
    // The executor runs synchronously, so a refusal still rejects rather than throws.
    return new Promise((resolve) => {
        resolve(releaseTrackerIssueFromCli(args, deps));
    });
}

function releaseTrackerIssueFromCli(args: string[], deps?: ReleaseCliDeps): number {
    const parsed = parseReleaseArgs(args);
    if (parsed.help) {
        console.log(`Usage: ${RELEASE_USAGE.slice('usage: '.length)}`);
        return 0;
    }
    if (parsed.issue === undefined || parsed.claim === undefined) {
        fail(RELEASE_USAGE);
    }
    // Resolved after the help branch so `--help` answers without the launcher environment.
    const wired = deps ?? realReleaseCliDeps(trustedClaimRuntime(process.env, 'issue:release'));
    wired.bindLauncher();
    const auth = wired.authenticate();
    try {
        const issue = parsed.issue;
        const claim = parsed.claim;
        const operation = () => releaseTrackerIssue(issue, claim, wired.createGh(auth.session), wired.log);
        wired.withLease(operation);
        return 0;
    } finally {
        auth.session.dispose();
    }
}
