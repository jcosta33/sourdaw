import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
    REVIEWER_BOT_NODE_ID,
    ORCHESTRATOR_USER_NODE_ID,
    authenticateOrchestrator,
    assertRequiredRepository,
    authenticateRole,
    resolvePrimaryRoot,
    spawnCapture,
    type GhSession,
} from './githubAppIdentity.ts';
import { fail } from './prContract.ts';
import { readBundleGeneratedSet, reviewBundlePath } from './prepareReview.ts';
import {
    reviewPublicationPayload,
    reviewPublicationPayloadDigest,
    type PublishReviewAuthentication,
    type PublishReviewPort,
    type ReviewDocument,
} from './publishReview.ts';
import {
    currentMutationOwnerFence,
    isReviewPublicationPullRequestMutationLockOwner,
    pullRequestMutationLockRef,
    readPullRequestMutationLockOid,
    readPullRequestMutationLockOwner,
    readPullRequestMutationLockReceipt,
    recordReviewPublicationRecoveryReceipt,
    replacePullRequestMutationLockOwner,
    releasePullRequestMutationLockOwner,
    mutationOwnerFenceIsLive,
    type PullRequestMutationLockOwner,
    type PullRequestMutationLockOwnerFence,
} from './pullRequestMutationLock.ts';
import { afterApprovalRoundFor, excludePriorApproval } from './reviewAfterApproval.ts';
import { legacyReviewPublicationIncidents } from './reviewPublicationLegacyIncidents.ts';
import {
    adoptLandedRecoveryReceipt,
    assertNoUnauthorizedLandedEvidence,
    assertReconciliationStable,
    assertSingleExactLandedReview,
    recoveryPublicationPort,
} from './reviewPublicationReceiptAdoption.ts';
import { recordRecoveredPublicationBindings } from './reviewPublicationRecoveryBinding.ts';
import { readRecoveryBundleDocument, requireMatchingRecoveryDigest } from './reviewPublicationRecoveryDocument.ts';
import {
    OPERATOR_ABSENT_ATTESTATION,
    hasExactRecoveryReceipt,
    isMatchingRecoveryReceipt,
    isReplayableAdoptedRecoveryReceipt,
    recoveryReceipt,
    type RecoveryReceipt,
} from './reviewPublicationRecoveryReceipt.ts';
import { inspectReviewPublicationRemote, type RecoveryInspection } from './reviewPublicationRemoteInspection.ts';

type ReviewPublicationLockOwner = Extract<PullRequestMutationLockOwner, { version: 3 }>;

type LegacyReviewPublicationIncident = (typeof legacyReviewPublicationIncidents)[number];

export type RecoverPublishReviewArgs = {
    number?: number;
    owner?: string;
    attestAbsent: boolean;
    help: boolean;
};

export type RecoverPublishReviewDependencies = {
    primaryRoot: () => string;
    authenticateReviewer: (primaryRoot: string) => Promise<PublishReviewAuthentication>;
    authenticateOrchestrator?: () => Promise<PublishReviewAuthentication>;
    repositoryName: (session: GhSession, primaryRoot: string) => string;
    inspect: (
        number: number,
        expectedActorNodeId: string,
        expectedHead: string,
        session: GhSession,
        primaryRoot: string
    ) => RecoveryInspection;
    /** The publication port a landed reviewer recovery binds the head's dossier through. */
    publicationPort?: (session: GhSession, primaryRoot: string) => PublishReviewPort;
    isOwnerLive?: (owner: ReviewPublicationLockOwner) => boolean;
    currentOwnerFence?: () => PullRequestMutationLockOwnerFence;
    isLegacyOwnerLive?: (pid: number) => boolean;
    legacyIncident?: (number: number, ownerOid: string) => LegacyReviewPublicationIncident | undefined;
    beforeReplayReceiptRelease?: (receipt: RecoveryReceipt) => void;
    afterRecoveryReceiptPersisted?: (receipt: RecoveryReceipt) => void;
};

const recoverPublishReviewUsage =
    'usage: pnpm review:publish:recover <pr-number> --owner <lock-object-id> [--attest-absent]';

export function parseRecoverPublishReviewArgs(args: string[]): RecoverPublishReviewArgs {
    if (args.length === 1 && args[0] === '--help') {
        return { help: true, attestAbsent: false };
    }
    const attestAbsentIndex = args.indexOf('--attest-absent');
    const flagArgs =
        attestAbsentIndex === -1 ? args : [...args.slice(0, attestAbsentIndex), ...args.slice(attestAbsentIndex + 1)];
    if (flagArgs.length !== 3 || !/^[1-9][0-9]*$/u.test(flagArgs[0] ?? '') || flagArgs[1] !== '--owner') {
        fail(recoverPublishReviewUsage);
    }
    const number = Number(flagArgs[0]);
    const owner = flagArgs[2];
    if (!Number.isSafeInteger(number) || owner === undefined || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(owner)) {
        fail(recoverPublishReviewUsage);
    }
    return { number, owner: owner.toLowerCase(), attestAbsent: attestAbsentIndex !== -1, help: false };
}

function defaultRecoverPublishReviewDependencies(): RecoverPublishReviewDependencies {
    return {
        primaryRoot: () => resolvePrimaryRoot(),
        authenticateReviewer: (primaryRoot) => authenticateRole({ primaryRoot, role: 'reviewer' }),
        authenticateOrchestrator,
        repositoryName: (session, primaryRoot) =>
            spawnCapture('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
                env: session.env,
                cwd: primaryRoot,
            }),
        inspect: (number, expectedActorNodeId, expectedHead, session, primaryRoot) => {
            const gh = (args: string[]) => spawnCapture('gh', args, { env: session.env, cwd: primaryRoot });
            return inspectReviewPublicationRemote(number, expectedActorNodeId, expectedHead, gh);
        },
        isOwnerLive: mutationOwnerFenceIsLive,
    };
}

function requireLegacyReviewPublicationIncident(
    incident: LegacyReviewPublicationIncident | undefined
): LegacyReviewPublicationIncident {
    if (incident === undefined) {
        fail('legacy review-publication recovery requires the exact trusted incident receipt');
    }
    return incident;
}

function requireReviewPublicationOwner(
    owner: PullRequestMutationLockOwner,
    number: number
): ReviewPublicationLockOwner {
    if (!isReviewPublicationPullRequestMutationLockOwner(owner)) {
        fail(`PR #${number} recovery requires a review-publication lock owner`);
    }
    return owner;
}

export type AttestedRecoveryOwner = {
    originalOwner: PullRequestMutationLockOwner;
    journaledOwner: ReviewPublicationLockOwner | undefined;
    legacyIncident: LegacyReviewPublicationIncident | undefined;
    expectedHead: string;
    expectedActorNodeId: string;
    attestAbsent: boolean;
};

export async function runRecoverPublishReviewLockCli(
    args: string[],
    dependencies: RecoverPublishReviewDependencies = defaultRecoverPublishReviewDependencies()
): Promise<number> {
    const parsed = parseRecoverPublishReviewArgs(args);
    if (parsed.help) {
        console.log(`Usage: ${recoverPublishReviewUsage.slice('usage: '.length)}`);
        return 0;
    }
    const number = parsed.number!;
    const ownerOid = parsed.owner!;
    const primaryRoot = dependencies.primaryRoot();
    const replayed = await recoverFromPersistedReceiptIfPossible(primaryRoot, number, ownerOid, dependencies);
    if (replayed !== undefined) {
        return replayed;
    }
    const attestation = attestRecoveryOwner(primaryRoot, number, ownerOid, parsed.attestAbsent, dependencies);
    return reconcileRecoveredOwner(primaryRoot, number, ownerOid, attestation, dependencies);
}

async function recoverFromPersistedReceiptIfPossible(
    primaryRoot: string,
    number: number,
    ownerOid: string,
    dependencies: RecoverPublishReviewDependencies
): Promise<number | undefined> {
    const currentOid = readPullRequestMutationLockOid(primaryRoot, pullRequestMutationLockRef(number), number);
    const persistedReceipt = readPullRequestMutationLockReceipt(primaryRoot, number, ownerOid);
    if (currentOid !== undefined && currentOid !== ownerOid) {
        replayAdoptedRecoveryReceipt(primaryRoot, number, ownerOid, currentOid, persistedReceipt, dependencies);
        return 0;
    }
    if (currentOid !== undefined) {
        return undefined;
    }
    if (!isMatchingRecoveryReceipt(persistedReceipt, number, ownerOid)) {
        fail(`PR #${number} review-publication lock is absent without an exact recovery receipt`);
    }
    if (persistedReceipt.version !== 2 || persistedReceipt.outcome !== 'landed') {
        console.log(`review-publication-lock-already-recovered:${number}:${ownerOid}`);
        return 0;
    }
    const originalOwner = readPullRequestMutationLockOwner(primaryRoot, ownerOid, number);
    if (!isReviewPublicationPullRequestMutationLockOwner(originalOwner)) {
        console.log(`review-publication-lock-already-recovered:${number}:${ownerOid}`);
        return 0;
    }
    const bundle = reviewBundlePath(primaryRoot, number, originalOwner.expectedHead);
    const planExists = existsSync(join(bundle, 'risk-plan.json'));
    const generatedPolicy = landedBundleGeneralPolicy(bundle);
    const round =
        afterApprovalRoundFor(primaryRoot, number, originalOwner.expectedHead, originalOwner.afterApprovalId) ?? bundle;
    const dossierExists = existsSync(join(round, 'dossier.json'));
    if (!planExists && dossierExists && !generatedPolicy) {
        fail(`review-publication recovery found a dossier without its risk plan at ${bundle}`);
    }
    if (!planExists && generatedPolicy && !dossierExists) {
        fail(`review-publication recovery requires the general dossier at ${round}`);
    }
    if (!planExists && !generatedPolicy && !landedBundleManifestRecordsRiskPlan(bundle)) {
        const attestation: AttestedRecoveryOwner = {
            originalOwner,
            journaledOwner: originalOwner,
            legacyIncident: undefined,
            expectedHead: originalOwner.expectedHead,
            expectedActorNodeId: originalOwner.reviewerActorNodeId,
            attestAbsent: false,
        };
        const document = readRecoveryBundleDocument(primaryRoot, number, attestation);
        const historicalDigest = reviewPublicationPayloadDigest(
            reviewPublicationPayload({
                commitId: originalOwner.expectedHead,
                event: document.event,
                body: document.body,
                comments: document.comments,
            })
        );
        if (historicalDigest !== originalOwner.payloadDigest) {
            fail('planless recovery cannot prove the retained historical publication payload');
        }
        console.log(`review-publication-lock-already-recovered:${number}:${ownerOid}`);
        return 0;
    }
    return adoptLandedRecoveryReceipt(primaryRoot, number, ownerOid, persistedReceipt, dependencies, {
        attestOwner: attestRecoveryOwner,
        readDocument: readRecoveryBundleDocument,
        requireDigest: requireMatchingRecoveryDigest,
    });
}

/**
 * A bundle with no manifest, or a readable manifest that records no generated risk plan, is a
 * legacy bundle. A present but unreadable or malformed manifest proves nothing about the plan, so it
 * fails closed instead of reporting the landed publication recovered without binding its dossier.
 */
function landedBundleGeneralPolicy(bundle: string): boolean {
    const path = join(bundle, 'manifest.json');
    if (!existsSync(path)) {
        return false;
    }
    let manifest: unknown;
    try {
        manifest = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
        fail(`review-publication recovery cannot read the bundle manifest at ${path}`);
    }
    if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
        fail(`review-publication recovery found a malformed bundle manifest at ${path}`);
    }
    return (manifest as { reviewPolicy?: unknown }).reviewPolicy === 'general-v1';
}

function landedBundleManifestRecordsRiskPlan(bundle: string): boolean {
    const path = join(bundle, 'manifest.json');
    if (!existsSync(path)) {
        return false;
    }
    let manifest: unknown;
    try {
        manifest = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
        fail(`review-publication recovery cannot read the bundle manifest at ${path}`);
    }
    if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
        fail(`review-publication recovery found a malformed bundle manifest at ${path}`);
    }
    if (!('generated' in manifest)) {
        return false;
    }
    const generated = readBundleGeneratedSet(bundle);
    if (generated === undefined) {
        fail(`review-publication recovery found a malformed generated list in ${path}`);
    }
    return generated.has('risk-plan.json');
}

function replayAdoptedRecoveryReceipt(
    primaryRoot: string,
    number: number,
    ownerOid: string,
    currentOid: string,
    persistedReceipt: unknown,
    dependencies: RecoverPublishReviewDependencies
): void {
    if (!isReplayableAdoptedRecoveryReceipt(persistedReceipt, number, ownerOid, currentOid)) {
        fail(`PR #${number} delivery lock ownership changed before recovery`);
    }
    const adoptedOwner = readPullRequestMutationLockOwner(primaryRoot, currentOid, number);
    const originalOwner = readPullRequestMutationLockOwner(primaryRoot, ownerOid, number);
    const originalApprovalId = isReviewPublicationPullRequestMutationLockOwner(originalOwner)
        ? originalOwner.afterApprovalId
        : undefined;
    if (
        !isReviewPublicationPullRequestMutationLockOwner(adoptedOwner) ||
        adoptedOwner.expectedHead !== persistedReceipt.head ||
        adoptedOwner.payloadDigest !== persistedReceipt.payloadDigest ||
        adoptedOwner.afterApprovalId !== originalApprovalId
    ) {
        fail('review-publication recovery receipt does not attest the exact adopted owner, head, and payload');
    }
    dependencies.beforeReplayReceiptRelease?.(persistedReceipt);
    releasePullRequestMutationLockOwner(primaryRoot, number, currentOid);
    console.log(`review-publication-lock-recovered:${number}:${ownerOid}:${persistedReceipt.outcome}`);
}

function attestRecoveryOwner(
    primaryRoot: string,
    number: number,
    ownerOid: string,
    attestAbsent: boolean,
    dependencies: RecoverPublishReviewDependencies
): AttestedRecoveryOwner {
    const originalOwner = readPullRequestMutationLockOwner(primaryRoot, ownerOid, number);
    const legacyIncident =
        originalOwner.version === 1
            ? requireTrustedLegacyIncident(number, ownerOid, originalOwner, dependencies)
            : undefined;
    const journaledOwner =
        originalOwner.version === 1 ? undefined : requireReviewPublicationOwner(originalOwner, number);
    if (journaledOwner !== undefined) {
        requireExactJournaledIncidentBinding(number, journaledOwner);
    }
    assertRecoveryOwnerNotLive(number, originalOwner, journaledOwner, dependencies);
    const expectedHead = legacyIncident?.expectedHead ?? journaledOwner?.expectedHead;
    const expectedActorNodeId = legacyIncident?.reviewerActorNodeId ?? journaledOwner?.reviewerActorNodeId;
    if (expectedHead === undefined || expectedActorNodeId === undefined) {
        fail(`PR #${number} recovery requires a review-publication lock owner`);
    }
    return { originalOwner, journaledOwner, legacyIncident, expectedHead, expectedActorNodeId, attestAbsent };
}

function requireTrustedLegacyIncident(
    number: number,
    ownerOid: string,
    originalOwner: Extract<PullRequestMutationLockOwner, { version: 1 }>,
    dependencies: RecoverPublishReviewDependencies
): LegacyReviewPublicationIncident {
    const trustedIncident = legacyReviewPublicationIncidents.find(
        (candidate) => candidate.number === number && candidate.ownerOid === ownerOid
    );
    const incident = (dependencies.legacyIncident ?? findLegacyIncident)(number, ownerOid);
    if (
        trustedIncident === undefined ||
        incident === undefined ||
        JSON.stringify(incident) !== JSON.stringify(trustedIncident) ||
        originalOwner.pid !== incident.owner.pid ||
        originalOwner.token !== incident.owner.token ||
        incident.definitiveNoMutationHttpStatus !== 422
    ) {
        fail('legacy review-publication recovery requires the exact trusted incident receipt');
    }
    return requireLegacyReviewPublicationIncident(incident);
}

function findLegacyIncident(number: number, ownerOid: string): LegacyReviewPublicationIncident | undefined {
    return legacyReviewPublicationIncidents.find(
        (candidate) => candidate.number === number && candidate.ownerOid === ownerOid
    );
}

function requireExactJournaledIncidentBinding(number: number, journaledOwner: ReviewPublicationLockOwner): void {
    const recovery = journaledOwner.recovery;
    if (recovery === undefined) {
        return;
    }
    const recoveryIncident = legacyReviewPublicationIncidents.find(
        (candidate) => candidate.number === number && candidate.ownerOid === recovery.legacyOwnerOid
    );
    if (
        recoveryIncident === undefined ||
        journaledOwner.expectedHead !== recoveryIncident.expectedHead ||
        journaledOwner.reviewerActorNodeId !== recoveryIncident.reviewerActorNodeId ||
        journaledOwner.payloadDigest !==
            reviewPublicationPayloadDigest(
                reviewPublicationPayload({
                    commitId: recoveryIncident.expectedHead,
                    event: recoveryIncident.preparedPayload.event,
                    body: recoveryIncident.preparedPayload.body,
                    comments: recoveryIncident.preparedPayload.comments,
                })
            ) ||
        journaledOwner.mutation.phase !== 'prepared' ||
        journaledOwner.mutation.epoch !== 1
    ) {
        fail('review-publication recovery requires an exact journaled incident binding');
    }
}

function assertRecoveryOwnerNotLive(
    number: number,
    originalOwner: PullRequestMutationLockOwner,
    journaledOwner: ReviewPublicationLockOwner | undefined,
    dependencies: RecoverPublishReviewDependencies
): void {
    if (journaledOwner !== undefined && (dependencies.isOwnerLive ?? mutationOwnerFenceIsLive)(journaledOwner)) {
        fail(`PR #${number} review-publication lock is still held by a live process`);
    }
    if (originalOwner.version !== 1) {
        return;
    }
    if (dependencies.isLegacyOwnerLive?.(originalOwner.pid) === true) {
        fail(`PR #${number} legacy review-publication lock is still held by a live process`);
    }
    if (dependencies.isLegacyOwnerLive === undefined) {
        try {
            process.kill(originalOwner.pid, 0);
            fail(`PR #${number} legacy review-publication lock is still held by a live process`);
        } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
                throw error;
            }
        }
    }
}

async function reconcileRecoveredOwner(
    primaryRoot: string,
    number: number,
    ownerOid: string,
    attestation: AttestedRecoveryOwner,
    dependencies: RecoverPublishReviewDependencies
): Promise<number> {
    if (
        attestation.expectedActorNodeId !== REVIEWER_BOT_NODE_ID &&
        attestation.expectedActorNodeId !== ORCHESTRATOR_USER_NODE_ID
    ) {
        fail('review-publication recovery retained an unknown actor');
    }
    const auth =
        attestation.expectedActorNodeId === ORCHESTRATOR_USER_NODE_ID
            ? await (
                  dependencies.authenticateOrchestrator ??
                  fail('orchestrator authentication is required for acceptance recovery')
              )()
            : await dependencies.authenticateReviewer(primaryRoot);
    try {
        if (auth.minted.actorNodeId !== attestation.expectedActorNodeId) {
            fail('review-publication recovery retained reviewer actor does not match the authenticated reviewer');
        }
        assertRequiredRepository(dependencies.repositoryName(auth.session, primaryRoot));
        const document = readRecoveryBundleDocument(primaryRoot, number, attestation);
        const expectedDigest = requireMatchingRecoveryDigest(primaryRoot, number, attestation, document);
        const firstRaw = dependencies.inspect(
            number,
            attestation.expectedActorNodeId,
            attestation.expectedHead,
            auth.session,
            primaryRoot
        );
        let first = firstRaw;
        if (attestation.journaledOwner?.afterApprovalId !== undefined) {
            first = excludePriorApproval(
                number,
                attestation.expectedHead,
                attestation.journaledOwner.afterApprovalId,
                firstRaw,
                (dependencies.publicationPort ?? recoveryPublicationPort)(auth.session, primaryRoot)
            );
        }
        assertNoUnauthorizedLandedEvidence(first, document, attestation.expectedHead, attestation.expectedActorNodeId);
        assertSingleExactLandedReview(first, document, attestation.expectedHead, attestation.expectedActorNodeId);
        const adoptedOwner = adoptedRecoveryOwner(number, ownerOid, attestation, expectedDigest, dependencies);
        const adoptedOid = replacePullRequestMutationLockOwner(primaryRoot, number, ownerOid, adoptedOwner);
        try {
            return releaseAdoptedOwnerWithRecoveryReceipt(
                primaryRoot,
                number,
                ownerOid,
                adoptedOid,
                first,
                document,
                attestation,
                expectedDigest,
                dependencies,
                auth.session
            );
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(
                `${message}; PR #${number} review-publication recovery preserved exact lock owner ${adoptedOid}`,
                { cause: error }
            );
        }
    } finally {
        auth.session.dispose();
    }
}

function adoptedRecoveryOwner(
    number: number,
    ownerOid: string,
    attestation: AttestedRecoveryOwner,
    expectedDigest: string,
    dependencies: RecoverPublishReviewDependencies
): PullRequestMutationLockOwner {
    const { originalOwner, journaledOwner, legacyIncident, expectedHead, expectedActorNodeId } = attestation;
    return {
        version: 3 as const,
        pid: process.pid,
        token: randomUUID(),
        operation: 'review-publication' as const,
        number,
        expectedHead,
        payloadDigest: expectedDigest,
        reviewerActorNodeId: expectedActorNodeId,
        afterApprovalId: journaledOwner?.afterApprovalId,
        ownerFence: dependencies.currentOwnerFence?.() ?? currentMutationOwnerFence(),
        mutation: {
            phase: legacyIncident === undefined ? journaledOwner!.mutation.phase : ('prepared' as const),
            epoch:
                legacyIncident === undefined
                    ? requireReviewPublicationOwner(originalOwner, number).mutation.epoch + 1
                    : 1,
            // An attested no-mutation proof must survive adoption: without it a crash between
            // adoption and receipt persistence recreates the unrecoverable owner it closed.
            ...(legacyIncident === undefined && journaledOwner!.mutation.definitiveNoMutationHttpStatus === 422
                ? { definitiveNoMutationHttpStatus: 422 as const }
                : {}),
        },
        ...(legacyIncident !== undefined
            ? {
                  recovery: {
                      legacyOwnerOid: ownerOid,
                      definitiveNoMutationHttpStatus: 422 as const,
                  },
              }
            : {}),
    };
}

function absentReleaseAuthorizedByOperator(outcome: 'landed' | 'absent', attestation: AttestedRecoveryOwner): boolean {
    const absentReleaseAuthorizedByJournal =
        attestation.journaledOwner?.mutation.phase === 'prepared' ||
        attestation.legacyIncident?.definitiveNoMutationHttpStatus === 422 ||
        attestation.journaledOwner?.mutation.definitiveNoMutationHttpStatus === 422;
    if (outcome === 'absent' && !absentReleaseAuthorizedByJournal && !attestation.attestAbsent) {
        fail(
            'review-publication recovery cannot release an owner that attempted a remote mutation without landed evidence'
        );
    }
    return outcome === 'absent' && attestation.attestAbsent && !absentReleaseAuthorizedByJournal;
}

function releaseAdoptedOwnerWithRecoveryReceipt(
    primaryRoot: string,
    number: number,
    ownerOid: string,
    adoptedOid: string,
    first: RecoveryInspection,
    document: ReviewDocument,
    attestation: AttestedRecoveryOwner,
    expectedDigest: string,
    dependencies: RecoverPublishReviewDependencies,
    session: GhSession
): number {
    const secondRaw = dependencies.inspect(
        number,
        attestation.expectedActorNodeId,
        attestation.expectedHead,
        session,
        primaryRoot
    );
    let second = secondRaw;
    if (attestation.journaledOwner?.afterApprovalId !== undefined) {
        second = excludePriorApproval(
            number,
            attestation.expectedHead,
            attestation.journaledOwner.afterApprovalId,
            secondRaw,
            (dependencies.publicationPort ?? recoveryPublicationPort)(session, primaryRoot)
        );
    }
    assertNoUnauthorizedLandedEvidence(second, document, attestation.expectedHead, attestation.expectedActorNodeId);
    assertReconciliationStable(first, second, document, attestation.expectedHead, attestation.expectedActorNodeId);
    const outcome = second.reviews.length === 1 ? 'landed' : 'absent';
    const operatorAttested = absentReleaseAuthorizedByOperator(outcome, attestation);
    // The dossier binding precedes the receipt: a crash between them leaves the adopted owner, whose
    // own recovery finds the binding already recorded and goes on to the receipt.
    if (outcome === 'landed' && attestation.expectedActorNodeId === REVIEWER_BOT_NODE_ID) {
        recordRecoveredPublicationBindings(
            {
                number,
                head: attestation.expectedHead,
                liveHead: second.head,
                state: second.state,
                reviewId: second.reviews[0]!.id,
                actorNodeId: attestation.expectedActorNodeId,
                roundBundle: afterApprovalRoundFor(
                    primaryRoot,
                    number,
                    attestation.expectedHead,
                    attestation.journaledOwner?.afterApprovalId
                ),
            },
            document,
            (dependencies.publicationPort ?? recoveryPublicationPort)(session, primaryRoot)
        );
    }
    const receipt = recoveryReceipt(
        number,
        ownerOid,
        adoptedOid,
        attestation.expectedHead,
        expectedDigest,
        outcome,
        operatorAttested ? OPERATOR_ABSENT_ATTESTATION : undefined
    );
    recordReviewPublicationRecoveryReceipt(primaryRoot, number, ownerOid, receipt);
    if (!hasExactRecoveryReceipt(readPullRequestMutationLockReceipt(primaryRoot, number, ownerOid), receipt)) {
        fail('review-publication recovery receipt does not attest the exact owner, head, payload, and outcome');
    }
    dependencies.afterRecoveryReceiptPersisted?.(receipt);
    releasePullRequestMutationLockOwner(primaryRoot, number, adoptedOid);
    console.log(`review-publication-lock-recovered:${number}:${ownerOid}:${outcome}`);
    return 0;
}
