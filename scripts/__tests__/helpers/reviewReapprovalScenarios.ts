import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readDeliveryReviewAuthorization } from '../../deliveryReviewAuthorization.ts';
import { REVIEWER_BOT_NODE_ID } from '../../githubAppIdentity.ts';
import type { GateProvenanceFacts } from '../../healthGateProvenance.ts';
import {
    parsePublishReviewArgs,
    publishPreparedReview,
    runPublishReviewCli,
    type PublishReviewCoordinatorDependencies,
    type PublishReviewPort,
    type ReviewDocument,
} from '../../publishReview.ts';
import {
    pullRequestMutationLockRef,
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

import type { RemotePublishedReview } from '../../reviewPublicationRemoteInspection.ts';

const number = 42;
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const early = '2026-12-28T01:00:00Z';
const completed = '2026-12-28T01:01:00Z';

function successfulHealth(): GateProvenanceFacts {
    return {
        commitStatusContexts: [],
        gateCheckRuns: [{ id: 202, status: 'completed', conclusion: 'success', appNodeId: 'MDM6QXBwMTUzNjg=', checkSuiteId: 10 }],
        workflowRuns: [{
            id: 100,
            path: '.github/workflows/health-gates.yml',
            headSha: head,
            checkSuiteId: 10,
            runAttempt: 1,
            status: 'completed',
            conclusion: 'success',
            attempts: [{ attempt: 1, conclusion: 'success', jobs: [
                { id: 201, name: 'Plan required checks', conclusion: 'success' },
                { id: 202, name: 'Gate', conclusion: 'success', completedAt: completed },
            ] }],
        }],
    };
}

function approval(body: string): ReviewDocument {
    return {
        format: 'compact-v1', event: 'APPROVE', body, comments: [],
        evidence: { headSha: head, claims: [{
            observed: 'The new approval has independent bound evidence',
            observable: 'The published head preserves its review history',
            verification: 'Hosted publication and recovery fixture',
        }] },
    };
}

function boundApproval(document: ReviewDocument, id: number) {
    const published = assembleGeneralReviewDossier({
        pr: number, headSha: head, baseSha: base, recommendation: 'approve',
        evidence: document.evidence?.claims ?? [], events: [{ kind: 'review-published', reviewId: id }],
    });
    return appendGeneralReviewDossierEvents(published, [{
        kind: 'delivery-authorized', reviewId: id, approvalReviewId: id, unresolvedThreads: 0,
        evidenceManifestDigest: nativeAuthorizedEvidenceDigest(published), intent: 'deliver',
    }]);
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
        pr: number, headSha: head, baseSha: base, baseRefName: 'main', reviewPolicy: 'general-v1',
        generated: ['manifest.json', 'diff.patch', 'review-size.json', 'pr.md', 'contracts/AGENTS.md'],
    });
    writeFileSync(join(bundle, 'diff.patch'), '');
    writeJson(join(bundle, 'review.json'), original);
    writeFileSync(join(bundle, 'dossier.json'), serializeGeneralReviewDossier(boundApproval(original, 99)));
    writeJson(join(round, 'review.json'), correction);
    const remote: RemotePublishedReview[] = [{
        id: 99, state: 'APPROVED', body: original.body, commitId: head,
        actorNodeId: REVIEWER_BOT_NODE_ID, comments: [], submittedAt: early,
    }];
    const state = {
        head, base, baseRef: 'main', mergeable: 'MERGEABLE', threads: 0, locked: false, posts: 0, healthReads: 0,
        health: successfulHealth(),
        beforeFence: (): void => undefined,
        afterPost: (): void => undefined,
    };
    let journal: Parameters<PullRequestReviewPublicationMutationBoundary['journalReviewPublication']>[0] | undefined;
    const port: PublishReviewPort = {
        primaryRoot: () => root,
        pullRequest: () => ({ state: 'OPEN', head: state.head, mergeable: state.mergeable }),
        readReviewJson: (path) => JSON.parse(readFileSync(path, 'utf8')) as unknown,
        bundleFileExists: existsSync,
        readBundleDiff: () => '',
        writeBundleText: (path, contents) => writeFileSync(path, contents),
        assertApprovalContext: () => {
            if (state.head !== head || state.base !== base || state.baseRef !== 'main') {
                throw new Error('approval context moved');
            }
            return { pr: number, headSha: head, baseSha: base, baseRefName: 'main' };
        },
        liveReviewMergeBase: () => state.base,
        liveReviewBaseRefName: () => state.baseRef,
        liveReviewComparison: () => ({ mergeBase: state.base, patch: '', numstat: Buffer.alloc(0) }),
        generalReviewPolicy: () => true,
        approvalHealth: () => {
            expect(state.locked).toBe(true);
            state.healthReads++;
            return state.health;
        },
        reviewState: () => ({
            latestReviewerStateOnHead: remote.at(-1)?.state ?? null,
            latestReviewerReviewDatabaseId: remote.at(-1)?.id ?? null,
            latestReviewerCommitOid: head,
            unresolvedThreads: state.threads,
        }),
        remoteReview: (_number, id) => remote.find((review) => review.id === id),
        reviewComments: () => [], publicReviews: () => [], publicReviewComments: () => [],
        postReview: (document) => {
            expect(state.locked).toBe(true);
            state.posts++;
            remote.push({
                id: 100, state: 'APPROVED', body: document.body, commitId: head,
                actorNodeId: REVIEWER_BOT_NODE_ID, comments: [], submittedAt: '2026-12-28T01:02:00Z',
            });
            state.afterPost();
            return { id: 100, actorNodeId: REVIEWER_BOT_NODE_ID, login: 'reviewer', commitId: head };
        },
        log: () => undefined,
    };
    const dependencies: PublishReviewCoordinatorDependencies = {
        primaryRoot: () => root,
        authenticateReviewer: async () => ({
            minted: { actorNodeId: REVIEWER_BOT_NODE_ID },
            session: { configDir: root, env: {}, dispose: () => undefined },
        }),
        repositoryName: () => 'jcosta33/sourdaw', reviewPort: () => port, publish: publishPreparedReview,
        serializeMutation: async (_root, _number, operation) => {
            state.beforeFence();
            state.locked = true;
            try {
                return await operation({
                    ownerOid: 'f'.repeat(40), journalReviewPublication: (value) => { journal = value; },
                    markRemoteMutationAttempt: () => undefined, registerSuccessfulCompletion: () => undefined,
                });
            } finally {
                state.locked = false;
            }
        },
    };
    const publish = () => runPublishReviewCli([String(number), '--reapprove', '99'], dependencies);
    const binding = () => readDeliveryReviewAuthorization(root, number, head, () => '', () => ({ general: true, base: state.base }));
    const recover = async () => {
        if (journal === undefined) {
            throw new Error('expected journal before interruption');
        }
        execFileSync('git', ['init'], { cwd: root, stdio: 'pipe' });
        const owner = writePullRequestMutationLockOwner(root, {
            ...journal, version: 3, pid: 999_999, token: randomUUID(), operation: 'review-publication', number,
            ownerFence: { kind: 'pid', pid: 999_999, startedAt: 'dead-fixture' },
            mutation: { phase: 'remote-mutation-attempted', epoch: 1 },
        }, number);
        execFileSync('git', ['update-ref', pullRequestMutationLockRef(number), owner], { cwd: root });
        const recovery = {
            primaryRoot: () => root, authenticateReviewer: dependencies.authenticateReviewer,
            repositoryName: dependencies.repositoryName, publicationPort: () => port,
            inspect: () => ({ state: 'OPEN', head: state.head, reviews: remote }),
            isOwnerLive: () => false,
            currentOwnerFence: () => ({ kind: 'pid' as const, pid: process.pid, startedAt: 'recovery-fixture' }),
        };
        state.locked = true;
        try {
            await runRecoverPublishReviewLockCli([String(number), '--owner', owner], recovery);
            await runRecoverPublishReviewLockCli([String(number), '--owner', owner], recovery);
        } finally {
            state.locked = false;
        }
    };
    return { root, bundle, round, original, correction, remote, state, port, dependencies, publish, binding, recover, writeJson };
}

export function registerReviewReapprovalScenarios(): void {
    describe('explicit same-head general reapproval', () => {
        it('keeps explicit reapproval separate from findings and legacy acceptance', () => {
            expect(parsePublishReviewArgs(['42', '--reapprove', '99'])).toEqual({ number: 42, help: false, reapproveId: 99 });
            expect(() => parsePublishReviewArgs(['42', '--reapprove', '99'], 'review:accept')).toThrow(/usage/);
            expect(() => parsePublishReviewArgs(['42', '--reapprove', '99', '--after-approval', '99'])).toThrow(/usage/);
        });

        it('refuses a fresh approval with green smoke while the whole workflow remains queued', async () => {
            const f = fixture();
            try {
                rmSync(join(f.bundle, 'dossier.json'));
                f.state.health.workflowRuns[0]!.status = 'queued';
                f.state.health.workflowRuns[0]!.conclusion = null;
                await expect(runPublishReviewCli(['42'], f.dependencies)).rejects.toThrow(/whole exact-head Health/);
                expect(f.state.posts).toBe(0);
                const dossier = parseNativeReviewDossier(JSON.parse(readFileSync(join(f.bundle, 'dossier.json'), 'utf8')));
                expect(deliveryAuthorization(dossier)).toBeUndefined();
            } finally { rmSync(f.root, { recursive: true, force: true }); }
        });

        it.each(['pending', 'failed-attempt', 'ambiguous-time', 'late-prior', 'foreign-prior', 'newer-review', 'threads', 'conflict'] as const)(
            'refuses reapproval for %s without changing the original record', async (scenario) => {
                const f = fixture();
                const original = readFileSync(join(f.bundle, 'dossier.json'));
                try {
                    const run = f.state.health.workflowRuns[0]!;
                    if (scenario === 'pending') { run.status = 'in_progress'; run.conclusion = null; }
                    if (scenario === 'failed-attempt') {
                        const success = run.attempts[0]!;
                        run.runAttempt = 2;
                        run.attempts = [{ ...success, conclusion: 'failure' }, { ...success, attempt: 2 }];
                    }
                    if (scenario === 'ambiguous-time') { delete f.remote[0]!.submittedAt; }
                    if (scenario === 'late-prior') { f.remote[0]!.submittedAt = completed; }
                    if (scenario === 'foreign-prior') { f.remote[0]!.actorNodeId = 'foreign'; }
                    if (scenario === 'newer-review') { f.remote.push({ ...f.remote[0]!, id: 101 }); }
                    if (scenario === 'threads') { f.state.threads = 1; }
                    if (scenario === 'conflict') { f.state.mergeable = 'CONFLICTING'; }
                    await expect(f.publish()).rejects.toThrow();
                    expect(f.state.posts).toBe(0);
                    expect(readFileSync(join(f.bundle, 'dossier.json'))).toEqual(original);
                    if (existsSync(join(f.round, 'dossier.json'))) {
                        const dossier = parseNativeReviewDossier(JSON.parse(readFileSync(join(f.round, 'dossier.json'), 'utf8')));
                        expect(deliveryAuthorization(dossier)).toBeUndefined();
                    }
                } finally { rmSync(f.root, { recursive: true, force: true }); }
            }
        );

        it('refuses an on-time approval even when a later workflow also succeeds', async () => {
            const f = fixture();
            try {
                const latest = f.state.health.workflowRuns[0]!;
                f.state.health.workflowRuns.unshift({
                    ...latest,
                    id: 90,
                    checkSuiteId: 9,
                    attempts: [{ attempt: 1, conclusion: 'success', jobs: [
                        { id: 190, name: 'Gate', conclusion: 'success', completedAt: '2026-12-28T00:59:00Z' },
                    ] }],
                });
                f.state.health.gateCheckRuns.unshift({
                    id: 190, status: 'completed', conclusion: 'success', appNodeId: 'MDM6QXBwMTUzNjg=', checkSuiteId: 9,
                });
                await expect(f.publish()).rejects.toThrow(/strictly precede/);
                expect(f.state.posts).toBe(0);
            } finally { rmSync(f.root, { recursive: true, force: true }); }
        });

        it('posts one fresh approval and replays with the root caller and authorization unchanged', async () => {
            const f = fixture();
            const original = readFileSync(join(f.bundle, 'dossier.json'));
            const caller = readFileSync(join(f.bundle, 'review.json'));
            try {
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
                expect(f.binding()).toMatchObject({ kind: 'required', authorization: { reviewId: 100, approvalReviewId: 100 } });
                await expect(runPublishReviewCli(['42', '--after-approval', '99'], f.dependencies)).rejects.toThrow(/requires REQUEST_CHANGES/);
                expect(f.state.healthReads).toBe(1);
            } finally { rmSync(f.root, { recursive: true, force: true }); }
        });

        it.each(['head', 'base', 'base-ref'] as const)('refuses %s movement before the fence writes', async (movement) => {
            const f = fixture();
            try {
                f.state.beforeFence = () => {
                    if (movement === 'head') { f.state.head = 'c'.repeat(40); }
                    if (movement === 'base') { f.state.base = 'c'.repeat(40); }
                    if (movement === 'base-ref') { f.state.baseRef = 'other'; }
                };
                await expect(f.publish()).rejects.toThrow();
                expect(f.state.posts).toBe(0);
            } finally { rmSync(f.root, { recursive: true, force: true }); }
        });

        it('refuses forged old-ID authority, changed evidence and an incomplete correction', async () => {
            const f = fixture();
            try {
                writeFileSync(join(f.round, 'dossier.json'), serializeGeneralReviewDossier(boundApproval(f.correction, 99)));
                expect(f.binding).toThrow(/fresh authorized evidence/);
                rmSync(join(f.round, 'dossier.json'));
                await f.publish();
                f.writeJson(join(f.round, 'review.json'), { ...f.correction, evidence: { headSha: head, claims: [] } });
                expect(f.binding).toThrow();
                f.writeJson(join(f.round, 'review.json'), f.correction);
                rmSync(join(f.round, 'dossier.json'));
                expect(f.binding).toThrow();
            } finally { rmSync(f.root, { recursive: true, force: true }); }
        });

        it.each(['stable', 'base-moved', 'head-moved'] as const)('recovers an interrupted POST once with %s context', async (context) => {
            const f = fixture();
            const original = readFileSync(join(f.bundle, 'dossier.json'));
            try {
                f.state.afterPost = () => {
                    if (context === 'base-moved') { f.state.base = 'c'.repeat(40); }
                    if (context === 'head-moved') {
                        f.state.head = 'c'.repeat(40);
                        for (const review of f.remote) { review.state = 'DISMISSED'; }
                    }
                    throw new Error('fixture interrupted after remote POST');
                };
                await expect(f.publish()).rejects.toThrow(/interrupted/);
                await f.recover();
                expect(f.state.posts).toBe(1);
                const supplemental = parseNativeReviewDossier(JSON.parse(readFileSync(join(f.round, 'dossier.json'), 'utf8')));
                if (context === 'stable') {
                    expect(deliveryAuthorization(supplemental)?.reviewId).toBe(100);
                    await f.publish();
                    expect(f.state.posts).toBe(1);
                    expect(f.binding()).toMatchObject({ authorization: { reviewId: 100 } });
                } else {
                    expect(deliveryAuthorization(supplemental)).toBeUndefined();
                    expect(f.binding).toThrow();
                }
                expect(readFileSync(join(f.bundle, 'dossier.json'))).toEqual(original);
            } finally { rmSync(f.root, { recursive: true, force: true }); }
        });
    });
}
