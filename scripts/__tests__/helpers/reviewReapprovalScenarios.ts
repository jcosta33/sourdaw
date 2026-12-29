import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readDeliveryReviewAuthorization } from '../../deliveryReviewAuthorization.ts';
import { REVIEWER_BOT_NODE_ID } from '../../githubAppIdentity.ts';
import { composeReviewCommentBody } from '../../prContract.ts';
import {
    parsePublishReviewArgs,
    publishPreparedReview,
    runPublishReviewCli,
    type PublishReviewCoordinatorDependencies,
    type PublishReviewPort,
    type ReviewDocument,
} from '../../publishReview.ts';
import {
    isReviewPublicationPullRequestMutationLockOwner,
    pullRequestMutationLockRef,
    readPullRequestMutationLockOid,
    readPullRequestMutationLockOwner,
    writePullRequestMutationLockOwner,
    type PullRequestReviewPublicationMutationBoundary,
} from '../../pullRequestMutationLock.ts';
import { runRecoverPublishReviewLockCli } from '../../recoverPublishReviewLock.ts';
import { afterApprovalRoundPath, reviewBundlePath } from '../../reviewBundleLocator.ts';
import { deliveryAuthorization } from '../../reviewDossierViews.ts';
import {
    appendGeneralReviewDossierEvents,
    assembleGeneralReviewDossier,
    nativeAuthorizedEvidenceDigest,
    parseNativeReviewDossier,
    serializeGeneralReviewDossier,
} from '../../reviewGeneralDossier.ts';

import type { GateProvenanceFacts } from '../../healthGateProvenance.ts';
import type { RecoveryInspection, RemotePublishedReview } from '../../reviewPublicationRemoteInspection.ts';

const number = 42;
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const early = '2026-12-28T01:00:00Z';
const completed = '2026-12-28T01:01:00Z';
const patch = [
    'diff --git a/scripts/target.ts b/scripts/target.ts',
    '--- a/scripts/target.ts',
    '+++ b/scripts/target.ts',
    '@@ -0,0 +1 @@',
    '+export const target = true;',
    '',
].join('\n');

function successfulHealth(): GateProvenanceFacts {
    return {
        commitStatusContexts: [],
        gateCheckRuns: [
            {
                id: 202,
                status: 'completed',
                conclusion: 'success',
                appNodeId: 'MDM6QXBwMTUzNjg=',
                checkSuiteId: 10,
            },
        ],
        workflowRuns: [
            {
                id: 100,
                path: '.github/workflows/health-gates.yml',
                headSha: head,
                checkSuiteId: 10,
                runAttempt: 1,
                status: 'completed',
                conclusion: 'success',
                attempts: [
                    {
                        attempt: 1,
                        conclusion: 'success',
                        jobs: [
                            { id: 201, name: 'Plan required checks', conclusion: 'success' },
                            { id: 202, name: 'Gate', conclusion: 'success', completedAt: completed },
                        ],
                    },
                ],
            },
        ],
    };
}

function approval(body: string): ReviewDocument {
    return {
        format: 'compact-v1',
        event: 'APPROVE',
        body,
        comments: [],
        evidence: {
            headSha: head,
            claims: [
                {
                    observed: 'The new approval has independent bound evidence',
                    observable: 'The published head preserves its review history',
                    verification: 'Hosted publication and recovery fixture',
                },
            ],
        },
    };
}

function boundApproval(document: ReviewDocument, id: number) {
    const published = assembleGeneralReviewDossier({
        pr: number,
        headSha: head,
        baseSha: base,
        recommendation: 'approve',
        evidence: document.evidence?.claims ?? [],
        events: [{ kind: 'review-published', reviewId: id }],
    });
    return appendGeneralReviewDossierEvents(published, [
        {
            kind: 'delivery-authorized',
            reviewId: id,
            approvalReviewId: id,
            unresolvedThreads: 0,
            evidenceManifestDigest: nativeAuthorizedEvidenceDigest(published),
            intent: 'deliver',
        },
    ]);
}

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-reapproval-'));
    const bundle = reviewBundlePath(root, number, head);
    const round = afterApprovalRoundPath(bundle, 99);
    mkdirSync(round, { recursive: true });
    const original = approval('Original general review.');
    const correction = approval('Fresh independent general review after whole Health success.');
    const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
    writeJson(join(bundle, 'manifest.json'), {
        pr: number,
        headSha: head,
        baseSha: base,
        baseRefName: 'main',
        reviewPolicy: 'general-v1',
        generated: ['manifest.json', 'diff.patch', 'review-size.json', 'pr.md', 'contracts/AGENTS.md'],
    });
    writeFileSync(join(bundle, 'diff.patch'), patch);
    writeJson(join(bundle, 'review.json'), original);
    writeFileSync(join(bundle, 'dossier.json'), serializeGeneralReviewDossier(boundApproval(original, 99)));
    writeJson(join(round, 'review.json'), correction);
    const remote: RemotePublishedReview[] = [
        {
            id: 99,
            state: 'APPROVED',
            body: original.body,
            commitId: head,
            actorNodeId: REVIEWER_BOT_NODE_ID,
            comments: [],
            submittedAt: early,
        },
    ];
    const state = {
        head,
        base,
        baseRef: 'main',
        mergeable: 'MERGEABLE',
        threads: 0,
        finalRootOnly: false,
        locked: false,
        posts: 0,
        healthReads: 0,
        health: successfulHealth(),
        beforeFence: (): void => undefined,
        afterHealth: (): void => undefined,
        afterReviewComments: (): void => undefined,
        beforeFinalContext: (): void => undefined,
        afterPost: (): void => undefined,
    };
    const reviewState = (latest = remote.at(-1)) => ({
        latestReviewerStateOnHead: latest?.state ?? null,
        latestReviewerReviewDatabaseId: latest?.id ?? null,
        latestReviewerCommitOid: head,
        unresolvedThreads: state.threads,
    });
    let journal: Parameters<PullRequestReviewPublicationMutationBoundary['journalReviewPublication']>[0] | undefined;
    const port: PublishReviewPort = {
        primaryRoot: () => root,
        pullRequest: () => ({ state: 'OPEN', head: state.head, mergeable: state.mergeable }),
        readReviewJson: (path) => JSON.parse(readFileSync(path, 'utf8')) as unknown,
        bundleFileExists: existsSync,
        readBundleDiff: () => patch,
        writeBundleText: (path, contents) => writeFileSync(path, contents),
        assertApprovalContext: () => {
            if (state.head !== head || state.base !== base || state.baseRef !== 'main') {
                throw new Error('approval context moved');
            }
            return { pr: number, headSha: head, baseSha: base, baseRefName: 'main' };
        },
        liveReviewMergeBase: () => state.base,
        liveReviewBaseRefName: () => state.baseRef,
        liveReviewComparison: () => ({
            mergeBase: state.base,
            patch,
            numstat: Buffer.from('1\t0\tscripts/target.ts\0'),
        }),
        generalReviewPolicy: () => true,
        approvalHealth: () => {
            expect(state.locked).toBe(true);
            state.healthReads++;
            state.afterHealth();
            return state.health;
        },
        reviewState: () => reviewState(),
        supplementalApprovalContext: () => {
            state.beforeFinalContext();
            if (state.head !== head || state.baseRef !== 'main' || state.base !== base) {
                return { kind: 'historical' };
            }
            if (state.mergeable !== 'MERGEABLE' && state.mergeable !== 'UNKNOWN' && state.mergeable !== 'CONFLICTING') {
                throw new Error('fixture mergeability is unavailable');
            }
            return {
                kind: 'current',
                mergeable: state.mergeable,
                review: reviewState(state.finalRootOnly ? remote[0] : undefined),
            };
        },
        remoteReview: (_number, id) => remote.find((review) => review.id === id),
        reviewComments: (_number, id) => {
            const comments = (remote.find((review) => review.id === id)?.comments ?? []).map((comment) => ({
                ...comment,
                id: id + 1000,
            }));
            state.afterReviewComments();
            return comments;
        },
        publicReviews: () => [],
        publicReviewComments: () => [],
        postReview: (document) => {
            expect(state.locked).toBe(true);
            state.posts++;
            const id = 99 + state.posts;
            remote.push({
                id,
                state: document.event === 'APPROVE' ? 'APPROVED' : 'CHANGES_REQUESTED',
                body: document.body,
                commitId: head,
                actorNodeId: REVIEWER_BOT_NODE_ID,
                comments: document.comments.map((comment) => ({
                    path: comment.path,
                    line: comment.line,
                    side: comment.side,
                    body: composeReviewCommentBody(comment),
                })),
                submittedAt: '2026-12-28T01:02:00Z',
            });
            state.afterPost();
            return { id, actorNodeId: REVIEWER_BOT_NODE_ID, login: 'reviewer', commitId: head };
        },
        log: () => undefined,
    };
    const dependencies: PublishReviewCoordinatorDependencies = {
        primaryRoot: () => root,
        authenticateReviewer: async () => ({
            minted: { actorNodeId: REVIEWER_BOT_NODE_ID },
            session: { configDir: root, env: {}, dispose: () => undefined },
        }),
        repositoryName: () => 'jcosta33/sourdaw',
        reviewPort: () => port,
        publish: publishPreparedReview,
        serializeMutation: async (_root, _number, operation) => {
            state.beforeFence();
            state.locked = true;
            try {
                return await operation({
                    ownerOid: 'f'.repeat(40),
                    journalReviewPublication: (value) => {
                        journal = value;
                    },
                    markRemoteMutationAttempt: () => undefined,
                    registerSuccessfulCompletion: () => undefined,
                });
            } finally {
                state.locked = false;
            }
        },
    };
    const publish = () => runPublishReviewCli([String(number), '--reapprove', '99'], dependencies);
    const binding = () =>
        readDeliveryReviewAuthorization(
            root,
            number,
            head,
            () => '',
            () => ({ general: true, base: state.base })
        );
    let recoveryOwner: string | undefined;
    let originalRecoveryOwner: string | undefined;
    const recover = async (inspect?: () => RecoveryInspection) => {
        if (journal === undefined) {
            throw new Error('expected journal before interruption');
        }
        if (recoveryOwner === undefined) {
            execFileSync('git', ['init'], { cwd: root, stdio: 'pipe' });
            recoveryOwner = writePullRequestMutationLockOwner(
                root,
                {
                    ...journal,
                    version: 3,
                    pid: 999_999,
                    token: randomUUID(),
                    operation: 'review-publication',
                    number,
                    ownerFence: { kind: 'pid', pid: 999_999, startedAt: 'dead-fixture' },
                    mutation: { phase: 'remote-mutation-attempted', epoch: 1 },
                },
                number
            );
            originalRecoveryOwner = recoveryOwner;
            execFileSync('git', ['update-ref', pullRequestMutationLockRef(number), recoveryOwner], { cwd: root });
        }
        const owner = recoveryOwner;
        const recovery = {
            primaryRoot: () => root,
            authenticateReviewer: dependencies.authenticateReviewer,
            repositoryName: dependencies.repositoryName,
            publicationPort: () => port,
            inspect: inspect ?? (() => ({ state: 'OPEN', head: state.head, reviews: remote })),
            isOwnerLive: () => false,
            currentOwnerFence: () => ({ kind: 'pid' as const, pid: process.pid, startedAt: 'recovery-fixture' }),
        };
        state.locked = true;
        try {
            await runRecoverPublishReviewLockCli([String(number), '--owner', owner], recovery);
            await runRecoverPublishReviewLockCli([String(number), '--owner', owner], recovery);
        } catch (error) {
            const retained = readPullRequestMutationLockOid(root, pullRequestMutationLockRef(number), number);
            if (retained !== undefined) {
                recoveryOwner = retained;
            }
            throw error;
        } finally {
            state.locked = false;
        }
    };
    const recoveryJournal = () => {
        const retained = readPullRequestMutationLockOid(root, pullRequestMutationLockRef(number), number);
        if (originalRecoveryOwner === undefined || retained === undefined) {
            throw new Error('expected a retained native recovery journal');
        }
        return {
            original: {
                oid: originalRecoveryOwner,
                record: readPullRequestMutationLockOwner(root, originalRecoveryOwner, number),
            },
            retained: {
                oid: retained,
                record: readPullRequestMutationLockOwner(root, retained, number),
            },
        };
    };
    const blockerRound = afterApprovalRoundPath(bundle, 100);
    const finding = async () => {
        mkdirSync(blockerRound, { recursive: true });
        writeJson(join(blockerRound, 'review.json'), {
            event: 'REQUEST_CHANGES',
            body: 'A fresh inline blocker after corrected approval.',
            comments: [
                {
                    path: 'scripts/target.ts',
                    line: 1,
                    side: 'RIGHT',
                    defect: 'The changed target still permits the wrong state',
                    consequence: 'The caller receives the wrong result',
                    done: 'Reject the wrong state at the target',
                },
            ],
        });
        return runPublishReviewCli(['42', '--after-approval', '100'], dependencies);
    };
    return {
        root,
        bundle,
        round,
        blockerRound,
        correction,
        remote,
        state,
        dependencies,
        publish,
        binding,
        recover,
        recoveryJournal,
        finding,
        writeJson,
    };
}

type Fixture = ReturnType<typeof fixture>;

async function withFixture(operation: (f: Fixture) => Promise<void>): Promise<void> {
    const f = fixture();
    try {
        await operation(f);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
}

function readDossier(path: string) {
    return parseNativeReviewDossier(JSON.parse(readFileSync(join(path, 'dossier.json'), 'utf8')));
}

function moveContext(f: Fixture, movement: string): void {
    switch (movement) {
        case 'head':
            f.state.head = 'c'.repeat(40);
            break;
        case 'base':
            f.state.base = 'c'.repeat(40);
            break;
        case 'base-ref':
            f.state.baseRef = 'other';
            break;
        case 'threads':
            f.state.threads = 1;
            break;
        case 'conflict':
            f.state.mergeable = 'CONFLICTING';
            break;
        case 'latest':
            f.remote.push({ ...f.remote[0]!, id: 102 });
            break;
        case 'prior-actor':
            f.remote[0]!.actorNodeId = 'foreign';
            break;
        case 'prior-head':
            f.remote[0]!.commitId = 'c'.repeat(40);
            break;
        case 'prior-state':
            f.remote[0]!.state = 'DISMISSED';
            break;
        case 'prior-body':
            f.remote[0]!.body = 'Changed public review';
            break;
        case 'prior-id':
            f.remote[0]!.id = 98;
            break;
        default:
            throw new Error(`unknown fixture movement ${movement}`);
    }
}

export function registerReviewReapprovalScenarios(): void {
    describe('explicit same-head general reapproval', () => {
        it('keeps explicit reapproval separate from findings and legacy acceptance', () => {
            expect(parsePublishReviewArgs(['42', '--reapprove', '99'])).toEqual({
                number: 42,
                help: false,
                reapproveId: 99,
            });
            expect(() => parsePublishReviewArgs(['42', '--reapprove', '99'], 'review:accept')).toThrow(/usage/);

            const contradictoryArguments = ['42', '--reapprove', '99', '--after-approval', '99'];
            expect(() => parsePublishReviewArgs(contradictoryArguments)).toThrow(/usage/);
        });

        it('refuses a fresh approval with green Desktop package smoke and pending whole Health', () =>
            withFixture(async (f) => {
                rmSync(join(f.bundle, 'dossier.json'));
                const health = f.state.health.workflowRuns[0]!;
                health.status = 'queued';
                health.conclusion = null;
                f.state.health.workflowRuns.push({
                    ...health,
                    id: 200,
                    path: '.github/workflows/desktop-package-smoke.yml',
                    checkSuiteId: 20,
                    status: 'completed',
                    conclusion: 'success',
                    attempts: [
                        {
                            attempt: 1,
                            conclusion: 'success',
                            jobs: [{ id: 300, name: 'Desktop package smoke', conclusion: 'success' }],
                        },
                    ],
                });
                f.state.afterHealth = () => {
                    expect(f.state.health.workflowRuns.map((run) => [run.path, run.status, run.conclusion])).toEqual([
                        ['.github/workflows/health-gates.yml', 'queued', null],
                        ['.github/workflows/desktop-package-smoke.yml', 'completed', 'success'],
                    ]);
                };
                await expect(runPublishReviewCli(['42'], f.dependencies)).rejects.toThrow(/whole exact-head Health/);
                expect(f.state.posts).toBe(0);
                expect(f.state.healthReads).toBe(1);
                expect(deliveryAuthorization(readDossier(f.bundle))).toBeUndefined();
            }));

        it.each(['pending', 'failed-attempt', 'contradictory-latest', 'ambiguous-time', 'late-prior'])(
            'refuses %s without changing the original record',
            (scenario) =>
                withFixture(async (f) => {
                    const original = readFileSync(join(f.bundle, 'dossier.json'));
                    const run = f.state.health.workflowRuns[0]!;
                    if (scenario === 'pending') {
                        run.status = 'in_progress';
                        run.conclusion = null;
                    }
                    if (scenario === 'failed-attempt' || scenario === 'contradictory-latest') {
                        const success = run.attempts[0]!;
                        run.runAttempt = 2;
                        if (scenario === 'failed-attempt') {
                            run.attempts = [
                                { ...success, conclusion: 'failure' },
                                { ...success, attempt: 2 },
                            ];
                        } else {
                            run.attempts = [success, { ...success, attempt: 2, conclusion: 'cancelled' }];
                        }
                    }
                    if (scenario === 'ambiguous-time') {
                        delete f.remote[0]!.submittedAt;
                    }
                    if (scenario === 'late-prior') {
                        f.remote[0]!.submittedAt = completed;
                    }
                    await expect(f.publish()).rejects.toThrow();
                    expect(f.state.posts).toBe(0);
                    expect(readFileSync(join(f.bundle, 'dossier.json'))).toEqual(original);
                })
        );

        it('refuses an on-time approval even when a later workflow also succeeds', () =>
            withFixture(async (f) => {
                const latest = f.state.health.workflowRuns[0]!;
                f.state.health.workflowRuns.unshift({
                    ...latest,
                    id: 90,
                    checkSuiteId: 9,
                    attempts: [
                        {
                            attempt: 1,
                            conclusion: 'success',
                            jobs: [
                                { id: 190, name: 'Gate', conclusion: 'success', completedAt: '2026-12-28T00:59:00Z' },
                            ],
                        },
                    ],
                });
                f.state.health.gateCheckRuns.unshift({
                    id: 190,
                    status: 'completed',
                    conclusion: 'success',
                    appNodeId: 'MDM6QXBwMTUzNjg=',
                    checkSuiteId: 9,
                });
                await expect(f.publish()).rejects.toThrow(/strictly precede/);
                expect(f.state.posts).toBe(0);
            }));

        it('posts one fresh approval and replays without changing root records', () =>
            withFixture(async (f) => {
                const original = readFileSync(join(f.bundle, 'dossier.json'));
                const caller = readFileSync(join(f.bundle, 'review.json'));
                await runPublishReviewCli(['42'], f.dependencies);
                expect(f.state.healthReads).toBe(0);
                await f.publish();
                const correction = readFileSync(join(f.round, 'dossier.json'));
                await f.publish();
                expect(f.state.posts).toBe(1);
                expect(f.state.healthReads).toBe(1);
                expect(readFileSync(join(f.bundle, 'dossier.json'))).toEqual(original);
                expect(readFileSync(join(f.bundle, 'review.json'))).toEqual(caller);
                expect(readFileSync(join(f.round, 'dossier.json'))).toEqual(correction);
                expect(f.binding()).toMatchObject({ authorization: { reviewId: 100, approvalReviewId: 100 } });
                await expect(runPublishReviewCli(['42', '--after-approval', '99'], f.dependencies)).rejects.toThrow(
                    /requires REQUEST_CHANGES/
                );
            }));

        it.each(['head', 'base', 'base-ref'])('refuses %s movement before the fence writes', (movement) =>
            withFixture(async (f) => {
                f.state.beforeFence = () => moveContext(f, movement);
                await expect(f.publish()).rejects.toThrow();
                expect(f.state.posts).toBe(0);
            })
        );

        it.each([
            'head',
            'base',
            'base-ref',
            'threads',
            'conflict',
            'latest',
            'prior-actor',
            'prior-head',
            'prior-state',
            'prior-body',
            'prior-id',
        ])('refuses %s movement during the hosted read before POST', (movement) =>
            withFixture(async (f) => {
                f.state.afterHealth = () => moveContext(f, movement);
                await expect(f.publish()).rejects.toThrow();
                expect(f.state.healthReads).toBe(1);
                expect(f.state.posts).toBe(0);
                expect(deliveryAuthorization(readDossier(f.round))).toBeUndefined();
            })
        );

        it('refuses forged old-ID authority, changed evidence and an incomplete correction', () =>
            withFixture(async (f) => {
                writeFileSync(
                    join(f.round, 'dossier.json'),
                    serializeGeneralReviewDossier(boundApproval(f.correction, 99))
                );
                expect(f.binding).toThrow(/fresh authorized evidence/);
                rmSync(join(f.round, 'dossier.json'));
                await f.publish();
                f.writeJson(join(f.round, 'review.json'), { ...f.correction, evidence: { headSha: head, claims: [] } });
                expect(f.binding).toThrow();
                f.writeJson(join(f.round, 'review.json'), f.correction);
                rmSync(join(f.round, 'dossier.json'));
                expect(f.binding).toThrow();
            }));

        it.each(['stable', 'base-moved', 'head-moved'])(
            'recovers an interrupted POST once with %s context',
            (context) =>
                withFixture(async (f) => {
                    const original = readFileSync(join(f.bundle, 'dossier.json'));
                    f.state.afterPost = () => {
                        if (context === 'base-moved') {
                            f.state.base = 'c'.repeat(40);
                            f.state.mergeable = 'CONFLICTING';
                        }
                        if (context === 'head-moved') {
                            f.state.head = 'c'.repeat(40);
                            f.state.mergeable = 'UNKNOWN';
                            for (const review of f.remote) {
                                review.state = 'DISMISSED';
                            }
                        }
                        throw new Error('fixture interrupted after remote POST');
                    };
                    await expect(f.publish()).rejects.toThrow(/interrupted/);
                    await f.recover();
                    expect(f.state.posts).toBe(1);
                    if (context === 'stable') {
                        expect(deliveryAuthorization(readDossier(f.round))?.reviewId).toBe(100);
                        await f.publish();
                        expect(f.state.posts).toBe(1);
                        expect(f.binding()).toMatchObject({ authorization: { reviewId: 100 } });
                    } else {
                        expect(deliveryAuthorization(readDossier(f.round))).toBeUndefined();
                        expect(f.binding).toThrow();
                    }
                    expect(readFileSync(join(f.bundle, 'dossier.json'))).toEqual(original);
                }),
            30_000
        );

        it.each([
            { mergeable: 'UNKNOWN', transition: 'after-post' },
            { mergeable: 'CONFLICTING', transition: 'after-post' },
            { mergeable: 'UNKNOWN', transition: 'review-comments' },
            { mergeable: 'CONFLICTING', transition: 'review-comments' },
        ])(
            'retains same-context recovery on $mergeable after $transition until mergeability is proved',
            ({ mergeable, transition }) =>
                withFixture(async (f) => {
                    const originalDossier = readFileSync(join(f.bundle, 'dossier.json'));
                    const originalCaller = readFileSync(join(f.bundle, 'review.json'));
                    f.state.afterPost = () => {
                        if (transition === 'after-post') {
                            f.state.mergeable = mergeable;
                        }
                        throw new Error('fixture interrupted after remote POST');
                    };
                    await expect(f.publish()).rejects.toThrow(/interrupted/);
                    const pendingDossier = readFileSync(join(f.round, 'dossier.json'));
                    const pendingCaller = readFileSync(join(f.round, 'review.json'));
                    const landed = JSON.stringify(f.remote);
                    let transitionReads = 0;
                    if (transition === 'review-comments') {
                        f.state.afterReviewComments = () => {
                            expect(f.state.mergeable).toBe('MERGEABLE');
                            transitionReads++;
                            f.state.mergeable = mergeable;
                        };
                    }
                    let failure: unknown;
                    try {
                        await f.recover();
                    } catch (error) {
                        failure = error;
                    }
                    if (!(failure instanceof Error)) {
                        throw new TypeError('expected native recovery to refuse uncertain mergeability');
                    }
                    expect(failure.message).toContain('requires live MERGEABLE');
                    expect(transitionReads).toBe(transition === 'review-comments' ? 1 : 0);
                    const { original, retained } = f.recoveryJournal();
                    expect(failure.message).toContain(retained.oid);
                    expect(retained.oid).not.toBe(original.oid);
                    if (
                        !isReviewPublicationPullRequestMutationLockOwner(original.record) ||
                        !isReviewPublicationPullRequestMutationLockOwner(retained.record)
                    ) {
                        throw new Error('expected the original review-publication journal and retained adopted owner');
                    }
                    expect(retained.record).toMatchObject({
                        operation: 'review-publication',
                        number,
                        expectedHead: head,
                        payloadDigest: original.record.payloadDigest,
                        reviewerActorNodeId: REVIEWER_BOT_NODE_ID,
                        afterApprovalId: 99,
                        mutation: { phase: 'remote-mutation-attempted' },
                    });
                    expect(deliveryAuthorization(readDossier(f.round))).toBeUndefined();
                    expect(readFileSync(join(f.round, 'dossier.json'))).toEqual(pendingDossier);
                    expect(readFileSync(join(f.round, 'review.json'))).toEqual(pendingCaller);
                    expect(JSON.stringify(f.remote)).toBe(landed);
                    expect(f.state.posts).toBe(1);

                    f.state.mergeable = 'MERGEABLE';
                    f.state.afterReviewComments = () => undefined;
                    await f.recover();
                    await f.publish();
                    const recovered = readDossier(f.round);
                    expect(deliveryAuthorization(recovered)?.reviewId).toBe(100);
                    expect(recovered.events.filter((event) => event.kind === 'review-published')).toHaveLength(1);
                    expect(recovered.events.filter((event) => event.kind === 'delivery-authorized')).toHaveLength(1);
                    expect(f.state.posts).toBe(1);
                    expect(JSON.stringify(f.remote)).toBe(landed);
                    expect(readFileSync(join(f.bundle, 'dossier.json'))).toEqual(originalDossier);
                    expect(readFileSync(join(f.bundle, 'review.json'))).toEqual(originalCaller);
                    expect(readFileSync(join(f.round, 'review.json'))).toEqual(pendingCaller);
                }),
            30_000
        );

        it.each([
            { path: 'fresh', change: 'base-ref' },
            { path: 'fresh', change: 'merge-base' },
            { path: 'fresh', change: 'latest-review' },
            { path: 'fresh', change: 'threads' },
            { path: 'recovery', change: 'base-ref' },
            { path: 'recovery', change: 'merge-base' },
            { path: 'recovery', change: 'latest-review' },
            { path: 'recovery', change: 'threads' },
        ])('withholds supplemental authority after late $change on the $path path', ({ path, change }) =>
            withFixture(async (f) => {
                const root = readFileSync(join(f.bundle, 'dossier.json'));
                const originalReview = JSON.stringify(f.remote[0]);
                if (path === 'recovery') {
                    f.state.afterPost = () => {
                        throw new Error('fixture interrupted after remote POST');
                    };
                    await expect(f.publish()).rejects.toThrow(/interrupted/);
                }
                let reads = 0;
                f.state.afterReviewComments = () => {
                    reads++;
                    if (change === 'base-ref') {
                        f.state.baseRef = 'other';
                    }
                    if (change === 'merge-base') {
                        f.state.base = 'c'.repeat(40);
                    }
                    if (change === 'latest-review') {
                        f.remote.push({ ...f.remote[1]!, id: 101 });
                    }
                    if (change === 'threads') {
                        f.state.threads = 1;
                    }
                };
                if (path === 'recovery') {
                    if (change === 'latest-review') {
                        await expect(f.recover()).rejects.toThrow(/ambiguous or non-exact/);
                    } else {
                        await f.recover();
                    }
                } else {
                    await f.publish();
                }
                expect(reads).toBe(1);
                expect(f.state.head).toBe(head);
                expect(f.state.mergeable).toBe('MERGEABLE');
                expect(f.state.posts).toBe(1);
                const historical = readDossier(f.round);
                expect(deliveryAuthorization(historical)).toBeUndefined();
                expect(historical.events.filter((event) => event.kind === 'review-published')).toHaveLength(1);
                expect(JSON.stringify(f.remote[0])).toBe(originalReview);
                expect(readFileSync(join(f.bundle, 'dossier.json'))).toEqual(root);
            })
        );

        it.each(['fresh', 'interrupted'])(
            'retains a stale original approval observation on the %s path until the replacement is visible',
            (path) =>
                withFixture(async (f) => {
                    const root = readFileSync(join(f.bundle, 'dossier.json'));
                    const rootCaller = readFileSync(join(f.bundle, 'review.json'));
                    if (path === 'interrupted') {
                        f.state.afterPost = () => {
                            throw new Error('fixture interrupted after remote POST');
                        };
                        await expect(f.publish()).rejects.toThrow(/interrupted/);
                    }
                    f.state.finalRootOnly = true;
                    if (path === 'fresh') {
                        await expect(f.publish()).rejects.toThrow(/still observes original approval 99/);
                    } else {
                        await expect(f.recover()).rejects.toThrow(/still observes original approval 99/);
                    }
                    const pending = readFileSync(join(f.round, 'dossier.json'));
                    const pendingCaller = readFileSync(join(f.round, 'review.json'));
                    const landed = JSON.stringify(f.remote);
                    expect(f.remote.map((review) => review.id)).toEqual([99, 100]);
                    expect(f.state.posts).toBe(1);
                    expect(deliveryAuthorization(readDossier(f.round))).toBeUndefined();
                    expect(readDossier(f.round).events.some((event) => event.kind === 'review-published')).toBe(false);
                    await expect(f.recover()).rejects.toThrow(/still observes original approval 99/);
                    const { original, retained } = f.recoveryJournal();
                    if (
                        !isReviewPublicationPullRequestMutationLockOwner(original.record) ||
                        !isReviewPublicationPullRequestMutationLockOwner(retained.record)
                    ) {
                        throw new TypeError('expected the original and retained review-publication journal');
                    }
                    expect(retained.oid).not.toBe(original.oid);
                    expect(retained.record).toMatchObject({
                        expectedHead: head,
                        afterApprovalId: 99,
                        payloadDigest: original.record.payloadDigest,
                        mutation: { phase: 'remote-mutation-attempted' },
                    });
                    expect(readFileSync(join(f.round, 'dossier.json'))).toEqual(pending);
                    expect(readFileSync(join(f.round, 'review.json'))).toEqual(pendingCaller);
                    expect(JSON.stringify(f.remote)).toBe(landed);
                    f.state.finalRootOnly = false;
                    expect(f.state.mergeable).toBe('MERGEABLE');
                    await f.recover();
                    await f.publish();
                    const recovered = readDossier(f.round);
                    expect(deliveryAuthorization(recovered)?.reviewId).toBe(100);
                    expect(recovered.events.filter((event) => event.kind === 'review-published')).toHaveLength(1);
                    expect(recovered.events.filter((event) => event.kind === 'delivery-authorized')).toHaveLength(1);
                    expect(f.state.posts).toBe(1);
                    expect(JSON.stringify(f.remote)).toBe(landed);
                    expect(readFileSync(join(f.bundle, 'dossier.json'))).toEqual(root);
                    expect(readFileSync(join(f.bundle, 'review.json'))).toEqual(rootCaller);
                    expect(readFileSync(join(f.round, 'review.json'))).toEqual(pendingCaller);
                }),
            30_000
        );

        it.each(['unavailable', 'inconsistent'])(
            'retains native recovery on a final %s context without authority',
            (failure) =>
                withFixture(async (f) => {
                    f.state.afterPost = () => {
                        throw new Error('fixture interrupted after remote POST');
                    };
                    await expect(f.publish()).rejects.toThrow(/interrupted/);
                    const pending = readFileSync(join(f.round, 'dossier.json'));
                    f.state.beforeFinalContext = () => {
                        throw new Error(`fixture final context ${failure}`);
                    };
                    await expect(f.recover()).rejects.toThrow(`fixture final context ${failure}`);
                    const retained = f.recoveryJournal().retained;
                    expect(retained.record).toMatchObject({ expectedHead: head, afterApprovalId: 99 });
                    expect(readFileSync(join(f.round, 'dossier.json'))).toEqual(pending);
                    expect(f.state.posts).toBe(1);
                    f.state.beforeFinalContext = () => undefined;
                    await f.recover();
                    expect(deliveryAuthorization(readDossier(f.round))?.reviewId).toBe(100);
                    expect(f.state.posts).toBe(1);
                }),
            30_000
        );

        it.each(['complete', 'interrupted'])(
            'publishes a genuine blocker after replacement approval on the %s path',
            (path) =>
                withFixture(async (f) => {
                    const original = readFileSync(join(f.bundle, 'dossier.json'));
                    await f.publish();
                    const correction = readFileSync(join(f.round, 'dossier.json'));
                    const rootCaller = readFileSync(join(f.bundle, 'review.json'));
                    const correctionCaller = readFileSync(join(f.round, 'review.json'));
                    const approvals = JSON.stringify(f.remote);
                    if (path === 'interrupted') {
                        f.state.afterPost = () => {
                            throw new Error('fixture interrupted after blocker POST');
                        };
                        await expect(f.finding()).rejects.toThrow(/interrupted/);
                        await f.recover();
                    } else {
                        await f.finding();
                    }
                    await f.finding();
                    expect(f.state.posts).toBe(2);
                    expect(f.remote.map((review) => [review.id, review.state])).toEqual([
                        [99, 'APPROVED'],
                        [100, 'APPROVED'],
                        [101, 'CHANGES_REQUESTED'],
                    ]);
                    expect(JSON.stringify(f.remote.slice(0, 2))).toBe(approvals);
                    expect(readDossier(f.blockerRound).recommendation).toBe('request-changes');
                    expect(readFileSync(join(f.bundle, 'review.json'))).toEqual(rootCaller);
                    expect(readFileSync(join(f.round, 'review.json'))).toEqual(correctionCaller);
                    expect(f.state.healthReads).toBe(1);
                    expect(readFileSync(join(f.bundle, 'dossier.json'))).toEqual(original);
                    expect(readFileSync(join(f.round, 'dossier.json'))).toEqual(correction);
                }),
            30_000
        );

        it.each(['duplicate-root', 'duplicate-replacement', 'unbound', 'foreign'])(
            'retains %s evidence when recovering a blocker after replacement approval',
            (extra) =>
                withFixture(async (f) => {
                    await f.publish();
                    f.state.afterPost = () => {
                        throw new Error('fixture interrupted after blocker POST');
                    };
                    await expect(f.finding()).rejects.toThrow(/interrupted/);
                    const ancestor = extra === 'duplicate-replacement' ? f.remote[1]! : f.remote[0]!;
                    const candidate = extra === 'unbound' ? { ...ancestor, id: 102 } : ancestor;
                    const inspection: RecoveryInspection = { state: 'OPEN', head, reviews: [...f.remote] };
                    if (extra === 'foreign') {
                        inspection.otherActorReviews = [{ ...candidate, id: 103, actorNodeId: 'foreign' }];
                    } else {
                        inspection.reviews.push(candidate);
                    }
                    await expect(f.recover(() => inspection)).rejects.toThrow();
                    expect(f.state.posts).toBe(2);
                }),
            30_000
        );
    });
}
