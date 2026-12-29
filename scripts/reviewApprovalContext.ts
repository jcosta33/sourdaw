import { isDeepStrictEqual } from 'node:util';

import {
    GITHUB_HTTPS_REMOTE,
    REQUIRED_REPOSITORY,
    REQUIRED_BASE_BRANCH,
    parseJson,
    ORCHESTRATOR_USER_NODE_ID,
    type GhSession,
    type spawnCapture,
    spawnCaptureBytes,
} from './githubAppIdentity.ts';
import { type GitRunner, withIsolatedGitTransport } from './isolatedGitTransport.ts';
import { fail, PR_STATE } from './prContract.ts';
import {
    SHA_PATTERN,
    fetchLiveBaseAndHead,
    readLivePullRequestBase,
    readLivePullRequestApprovalBase,
    readReviewBundleContext,
    resolveActualBaseMergeBase,
    reviewBundlePath,
    type ReviewBundleContext,
} from './prepareReview.ts';
import { readPullRequestReviewState, type ReviewState } from './pullRequestReviewState.ts';
import { assertReviewerModelAdmission, reviewerModelAdvisory, type AuthorshipLabel } from './reviewerModelDiversity.ts';
import { readReviewPolicyMarker } from './reviewPolicyMarker.ts';
import { prepareReviewDossierPublication } from './reviewPublicationBinding.ts';
import {
    assertLandedStackParent,
    parseStackParents,
    readRegisteredLaneStack,
    stackParentCandidates,
    stackParentQuery,
} from './stackedLanes.ts';

import type { PublishReviewPort, ReviewDocument } from './publishReview.ts';

/** Read the historical policy from the verified base and trusted ancestor. */
export function readSameModelBlindSessionsPolicy(
    primaryRoot: string,
    base: string,
    capture: typeof spawnCapture
): boolean {
    return readReviewPolicyMarker(primaryRoot, base, capture, '<!-- sourdaw-review-same-model-blind-sessions-v1 -->');
}

/** Apply fresh reviewer admission after the plan's live comparison is verified. */
export function prepareReviewerPolicyDossier(input: {
    number: number;
    head: string;
    createdAt?: string;
    labels: readonly AuthorshipLabel[];
    bundle: string;
    document: ReviewDocument;
    port: PublishReviewPort;
    actorNodeId: string;
    approvalContext?: ReviewBundleContext;
    replaysRecordedPublication: boolean;
    roundBundle?: string;
    general?: boolean;
    generalBase?: string;
    generalBaseRefName?: string;
}): string | undefined {
    const {
        number,
        head,
        createdAt,
        labels,
        bundle,
        document,
        port,
        actorNodeId,
        approvalContext,
        replaysRecordedPublication,
    } = input;
    if (actorNodeId === ORCHESTRATOR_USER_NODE_ID) {
        if (input.general === true) {
            fail('legacy acceptance cannot authorize a general review');
        }
        return undefined;
    }
    if (
        input.general === true &&
        (input.generalBase === undefined ||
            (document.event === 'APPROVE' && approvalContext?.baseSha !== input.generalBase))
    ) {
        fail('general review approval context does not match the selected merge base');
    }
    let blindSessionBase: string | undefined = input.general ? input.generalBase : undefined;
    let freshAdmission: ((base: string | undefined) => void) | undefined;
    if (!replaysRecordedPublication && input.general !== true) {
        freshAdmission = (base) => {
            assertReviewerModelAdmission({
                actorNodeId,
                authorLabels: labels,
                document,
                blindSessions: () => {
                    if (base !== undefined && port.sameModelBlindSessionsPolicy?.(base) === true) {
                        if (document.event === 'APPROVE' && approvalContext?.baseSha !== base) {
                            fail('approval context does not match the verified governing merge base');
                        }
                        if (document.event === 'REQUEST_CHANGES') {
                            blindSessionBase = base;
                        }
                        return { head };
                    }
                    return undefined;
                },
            });
            const advisory = reviewerModelAdvisory(document, labels);
            if (advisory !== undefined) {
                port.log(advisory);
            }
        };
    }
    prepareReviewDossierPublication({
        number,
        head,
        createdAt,
        bundle,
        document,
        port,
        authorLabels: input.labels,
        freshAdmission,
        roundBundle: input.roundBundle,
        general: input.general,
        generalBase: input.generalBase,
        generalBaseRefName: input.generalBaseRefName,
    });
    return blindSessionBase;
}

export function assertSameApprovalContext(
    expected: ReviewBundleContext | undefined,
    actual: ReviewBundleContext
): void {
    if (
        expected === undefined ||
        expected.pr !== actual.pr ||
        expected.baseRefName !== actual.baseRefName ||
        expected.baseSha !== actual.baseSha ||
        expected.headSha !== actual.headSha
    ) {
        fail('approval context does not match the prepared review bundle');
    }
}

export function publicationApprovalContext(
    number: number,
    head: string,
    document: ReviewDocument,
    port: PublishReviewPort
): ReviewBundleContext | undefined {
    if (document.event !== 'APPROVE') {
        return undefined;
    }
    if (port.assertApprovalContext === undefined) {
        fail('fresh APPROVE requires an approval context reader');
    }
    const context = port.assertApprovalContext(number, head, reviewBundlePath(port.primaryRoot(), number, head));
    if (
        context.pr !== number ||
        context.headSha !== head ||
        context.baseRefName !== REQUIRED_BASE_BRANCH ||
        context.baseSha === ''
    ) {
        fail('fresh APPROVE requires the matching main approval context');
    }
    return { pr: context.pr, baseRefName: context.baseRefName, baseSha: context.baseSha, headSha: context.headSha };
}

function liveCommands(primaryRoot: string, session: GhSession, capture: typeof spawnCapture) {
    const gh = (args: string[]) => capture('gh', args, { cwd: primaryRoot, env: session.env });
    const git = (args: string[]) => capture('git', args, { cwd: primaryRoot, env: session.env });
    const gitUntrimmed = (args: string[]) => capture('git', args, { cwd: primaryRoot, env: session.env, trim: false });
    const repository: GitRunner = {
        capture: git,
        run: (args) => {
            git(args);
        },
    };
    const credential = { token: session.env.GH_TOKEN ?? '', helperDir: session.configDir };
    const fetch = (shas: string[]) =>
        withIsolatedGitTransport(repository, credential, (transport) => {
            transport.run(['fetch', '--no-tags', '--no-write-fetch-head', GITHUB_HTTPS_REMOTE, ...shas]);
        });
    const fetchBaseAndHead = (input: {
        baseRefName: string;
        baseRefTargetOid: string;
        baseRefOid: string;
        headRefOid: string;
    }) => fetchLiveBaseAndHead(repository, credential, input);
    return { gh, git, gitUntrimmed, fetch, fetchBaseAndHead };
}

/**
 * The comparison a fresh publication binds its bundle to, read from live pull-request facts and git
 * objects rather than from caller-editable bundle files. The patch and numstat use exactly the
 * arguments `review:prepare` writes `diff.patch` and the risk plan from. Any base branch is
 * accepted: a stack child is reviewed against its parent's head.
 */
export type LiveReviewComparison = { mergeBase: string; patch: string | Buffer; numstat: Buffer };

/** Read the live merge base under the publication lock without rebuilding the patch. */
export function readLiveReviewMergeBase(
    primaryRoot: string,
    number: number,
    head: string,
    session: GhSession,
    capture: typeof spawnCapture
): string {
    const { gh, git, fetchBaseAndHead } = liveCommands(primaryRoot, session, capture);
    const pr = readLivePullRequestBase(gh, number, 'live review comparison');
    if (pr.headRefOid !== head || !SHA_PATTERN.test(head)) {
        fail(`fresh review publication requires pull request #${number} to stand at head ${head}`);
    }
    const fetchedBaseOid = fetchBaseAndHead({
        baseRefName: pr.baseRefName,
        baseRefTargetOid: pr.baseRefTargetOid,
        baseRefOid: pr.baseRefOid,
        headRefOid: head,
    });
    return resolveActualBaseMergeBase({
        baseRefName: pr.baseRefName,
        reportedBaseOid: pr.baseRefOid,
        actualBaseOid: pr.baseRefTargetOid,
        fetchedBaseOid,
        headOid: head,
        mergeBase: (left, right) => git(['merge-base', left, right]),
    });
}

export function readLiveReviewBaseRefName(
    primaryRoot: string,
    number: number,
    head: string,
    session: GhSession,
    capture: typeof spawnCapture
): string {
    const { gh } = liveCommands(primaryRoot, session, capture);
    const pr = readLivePullRequestBase(gh, number, 'live review base branch');
    if (pr.headRefOid !== head) {
        fail('fresh review requires the current head and a readable base branch');
    }
    return pr.baseRefName;
}

export function readLiveReviewComparison(
    primaryRoot: string,
    number: number,
    head: string,
    session: GhSession,
    capture: typeof spawnCapture,
    captureBytes: typeof spawnCaptureBytes = spawnCaptureBytes
): LiveReviewComparison {
    const { gitUntrimmed } = liveCommands(primaryRoot, session, capture);
    const mergeBase = readLiveReviewMergeBase(primaryRoot, number, head, session, capture);
    return {
        mergeBase,
        patch: captureBytes('git', ['diff', `${mergeBase}...${head}`], {
            cwd: primaryRoot,
            env: session.env,
            maxBufferBytes: 512 * 1024 * 1024,
        }),
        numstat: Buffer.from(gitUntrimmed(['diff', '--numstat', '-z', `${mergeBase}...${head}`])),
    };
}

type SupplementalApprovalMergeability = 'MERGEABLE' | 'UNKNOWN' | 'CONFLICTING';

export type SupplementalApprovalContext =
    | { kind: 'historical' }
    | { kind: 'current'; mergeable: SupplementalApprovalMergeability; review: ReviewState };

function readSupplementalApprovalBase(
    gh: (args: string[]) => string,
    number: number
): ReturnType<typeof readLivePullRequestApprovalBase> & { mergeable: SupplementalApprovalMergeability } {
    const label = 'supplemental approval context';
    const base = readLivePullRequestApprovalBase(gh, number, label);
    if (base.state !== 'OPEN' && base.state !== 'CLOSED' && base.state !== 'MERGED') {
        fail(`${label}: pull request state is unavailable`);
    }
    const mergeable = base.mergeable;
    if (mergeable !== 'MERGEABLE' && mergeable !== 'UNKNOWN' && mergeable !== 'CONFLICTING') {
        fail(`${label}: pull request mergeability is unavailable`);
    }
    return { ...base, mergeable };
}

export function readSupplementalApprovalContext(
    primaryRoot: string,
    number: number,
    head: string,
    bundle: string,
    session: GhSession,
    capture: typeof spawnCapture
): SupplementalApprovalContext {
    const { gh, git, fetchBaseAndHead } = liveCommands(primaryRoot, session, capture);
    const expected = readReviewBundleContext(bundle);
    if (expected.pr !== number || expected.headSha !== head) {
        fail('supplemental approval manifest does not bind its published head');
    }
    const read = () => readSupplementalApprovalBase(gh, number);
    const observed = read();
    if (
        observed.state !== PR_STATE.OPEN ||
        observed.headRefOid !== head ||
        observed.baseRefName !== expected.baseRefName
    ) {
        if (!isDeepStrictEqual(observed, read())) {
            fail('supplemental approval context changed during reconciliation');
        }
        return { kind: 'historical' };
    }
    const fetchedBaseOid = fetchBaseAndHead(observed);
    if (fetchedBaseOid !== observed.baseRefTargetOid) {
        fail('supplemental approval base target changed during fetch');
    }
    const baseSha = resolveActualBaseMergeBase({
        baseRefName: observed.baseRefName,
        reportedBaseOid: observed.baseRefOid,
        actualBaseOid: observed.baseRefTargetOid,
        fetchedBaseOid,
        headOid: head,
        mergeBase: (left, right) => git(['merge-base', left, right]),
    });
    const review = readPullRequestReviewState(number, head, REQUIRED_REPOSITORY, gh);
    const final = read();
    if (!isDeepStrictEqual(observed, final)) {
        fail('supplemental approval context changed during reconciliation');
    }
    if (baseSha !== expected.baseSha) {
        return { kind: 'historical' };
    }
    return { kind: 'current', mergeable: final.mergeable, review };
}

export function readLiveApprovalContext(
    primaryRoot: string,
    number: number,
    head: string,
    bundle: string,
    session: GhSession,
    capture: typeof spawnCapture
): ReviewBundleContext {
    const { gh, git, fetch, fetchBaseAndHead } = liveCommands(primaryRoot, session, capture);
    const pr = readLivePullRequestBase(gh, number, 'approval context');
    if (
        pr.number !== number ||
        pr.state !== PR_STATE.OPEN ||
        pr.headRefOid !== head ||
        pr.baseRefName !== REQUIRED_BASE_BRANCH ||
        !SHA_PATTERN.test(head)
    ) {
        fail('fresh APPROVE requires an open current-head pull request based on main');
    }
    const fetchedBaseOid = fetchBaseAndHead({
        baseRefName: pr.baseRefName,
        baseRefTargetOid: pr.baseRefTargetOid,
        baseRefOid: pr.baseRefOid,
        headRefOid: head,
    });
    const baseSha = resolveActualBaseMergeBase({
        baseRefName: pr.baseRefName,
        reportedBaseOid: pr.baseRefOid,
        actualBaseOid: pr.baseRefTargetOid,
        fetchedBaseOid,
        headOid: head,
        mergeBase: (left, right) => git(['merge-base', left, right]),
    });
    const context = {
        pr: number,
        headSha: head,
        baseRefName: pr.baseRefName,
        baseSha,
    };
    assertSameApprovalContext(readReviewBundleContext(bundle), context);
    const descriptor = readRegisteredLaneStack(primaryRoot, pr.headRefName, git);
    if (descriptor !== undefined) {
        if (descriptor.parentPullRequest === undefined) {
            fail('approval requires a pinned stack parent pull request');
        }
        assertLandedStackParent(descriptor, head, pr.baseRefTargetOid, {
            parents: (branch) => {
                const parents = parseStackParents(gh(stackParentQuery(branch)));
                for (const parent of stackParentCandidates(descriptor, parents)) {
                    const shas = [parent.headSha];
                    if (parent.mergeCommit !== undefined) {
                        if (!SHA_PATTERN.test(parent.mergeCommit)) {
                            fail('invalid stack parent merge commit');
                        }
                        shas.push(parent.mergeCommit);
                    }
                    fetch(shas);
                }
                return parents;
            },
            isAncestor: (ancestor, descendant) => git(['merge-base', ancestor, descendant]) === ancestor,
        });
    }
    return context;
}

/** The live pull request a publication reads: state, head, authorship labels and creation time. */
export function readPublicationPullRequest(
    number: number,
    gh: (args: string[]) => string
): ReturnType<PublishReviewPort['pullRequest']> {
    const pullRequest = parseJson<{
        state?: unknown;
        headRefOid?: unknown;
        mergeable?: unknown;
        labels?: unknown;
        createdAt?: unknown;
    }>(
        gh([
            'pr',
            'view',
            String(number),
            '--repo',
            REQUIRED_REPOSITORY,
            '--json',
            'state,headRefOid,mergeable,labels,createdAt',
        ]),
        'review publication pull request'
    );
    if (typeof pullRequest.state !== 'string' || typeof pullRequest.headRefOid !== 'string') {
        fail('review publication pull request is unreadable');
    }
    return {
        state: pullRequest.state,
        head: pullRequest.headRefOid,
        mergeable: typeof pullRequest.mergeable === 'string' ? pullRequest.mergeable : undefined,
        labels: readAuthorshipLabels(pullRequest.labels),
        createdAt: typeof pullRequest.createdAt === 'string' ? pullRequest.createdAt : undefined,
    };
}

/**
 * `gh pr view --json labels` answers [{name, description}]; the reviewer-model admission check
 * identifies the authorship label by its `Authored by ` description fence, so both fields travel
 * together. Absent labels mean not-comparable, never fatal.
 */
function readAuthorshipLabels(labels: unknown): AuthorshipLabel[] | undefined {
    if (!Array.isArray(labels)) {
        return undefined;
    }
    return labels.flatMap((label): AuthorshipLabel[] => {
        if (typeof label !== 'object' || label === null) {
            return [];
        }
        const name = (label as Record<string, unknown>).name;
        if (typeof name !== 'string') {
            return [];
        }
        const description = (label as Record<string, unknown>).description;
        const entry: AuthorshipLabel = { name };
        if (typeof description === 'string') {
            entry.description = description;
        }
        return [entry];
    });
}
