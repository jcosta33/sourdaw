import {
    assertFindingLineage,
    renderFindingLineage,
    type FindingLineage,
    type LineageFinding,
} from '../findingLineage.ts';
import { AUTHOR_BOT_NODE_ID, isAuthorBotNodeId } from '../githubAppIdentity.ts';
import { fail, PR_STATE } from '../prContract.ts';
import { withPullRequestMutationLock, type PullRequestMutationSerialization } from '../pullRequestMutationLock.ts';
import {
    commentClientMutationId,
    type IssueComment,
    type PullRequestCloseReceipt,
    type SupersedePullRequestPort,
    type SupersededPullRequest,
} from '../supersedePullRequestGh.ts';
import {
    cleanupStaleLineage,
    partitionExpectedStaleComments,
    resolveStaleLineageRecovery,
    validatedRecoverableStaleLineageComments,
    type StaleLineageRecovery,
    type StaleRecoveryChecks,
} from '../supersedeStaleLineageRecovery.ts';

import {
    compensateSupersession,
    throwWithCompensation,
    VerifiedSupersessionCompensationError,
} from './compensation.ts';
import {
    type MarkerSpec,
    type MarkerPair,
    type CommentTransaction,
    type CompletedParentBinding,
    type StackedParentProof,
} from './contracts.ts';
import { assertLineageBinding, lineageFindings, assertFindingsUnchanged } from './lineage.ts';
import {
    RECEIPT_LABEL,
    LINEAGE_LABEL,
    expectedReceiptBody,
    validatedCommentMarkers,
    requireOneOrMoreCommentMarker,
    convergeCommentMarkers,
    findReusableComment,
    assertFinalSupersession,
    assertCompletedSupersession,
    closureMarkerIds,
    assertCommentReceipt,
    assertCommentBody,
} from './markers.ts';
import { completedParentBinding, stackedParentMarker } from './parent-binding.ts';
import {
    inspectStackedParentProof,
    checkedChildBaseRef,
    assertStackedParentProofUnchanged,
    assertLocalStackEvidenceCurrent,
    assertSupersessionAuthoritiesCurrent,
} from './stacked-proof.ts';
import {
    errorMessage,
    assertOldBinding,
    assertOpen,
    assertReplacementIdentityAndMerge,
    assertStableOpen,
    assertCloseReceipt,
} from './validators.ts';

type SupersessionInput = {
    oldNumber: number;
    expectedHead: string;
    replacementNumber: number;
    supersededParentNumber?: number;
    parentReplacementNumber?: number;
    lineage: FindingLineage;
    authorNodeId: string;
    port: SupersedePullRequestPort;
    recoverStaleLineageOwner?: string;
};

type SupersessionOutcome = { success: string } | { compensated: VerifiedSupersessionCompensationError };

/** The production entrypoint holds one shared per-PR owner through reads, writes, replay and compensation. */
export async function serializedSupersedePullRequest(
    primaryRoot: string,
    input: SupersessionInput,
    serialize: PullRequestMutationSerialization = withPullRequestMutationLock
): Promise<string> {
    return serializedPullRequestClosure(
        primaryRoot,
        input.oldNumber,
        'supersession',
        input.port,
        (port) => {
            const stale = resolveStaleLineageRecovery(
                primaryRoot,
                input.oldNumber,
                input.expectedHead,
                input.recoverStaleLineageOwner
            );
            return supersedePullRequest(
                input.oldNumber,
                input.expectedHead,
                input.replacementNumber,
                input.lineage,
                input.authorNodeId,
                port,
                input.supersededParentNumber,
                input.parentReplacementNumber,
                stale?.recovery,
                stale?.assertCurrent
            );
        },
        serialize
    );
}

/** Native closures share ownership and the verified OPEN-compensation release rule. */
export async function serializedPullRequestClosure(
    primaryRoot: string,
    number: number,
    operation: 'supersession' | 'retirement',
    inputPort: SupersedePullRequestPort,
    close: (port: SupersedePullRequestPort) => string,
    serialize: PullRequestMutationSerialization = withPullRequestMutationLock
): Promise<string> {
    let attemptedOwner: string | undefined;
    const failureState: { unsafe: boolean } = { unsafe: false };
    let outcome: SupersessionOutcome;
    try {
        outcome = await serialize(primaryRoot, number, (boundary): Promise<SupersessionOutcome> => {
            const markMutation = () => {
                boundary.markRemoteMutationAttempt();
                attemptedOwner = boundary.ownerOid;
            };
            const port: SupersedePullRequestPort = {
                ...inputPort,
                log: () => undefined,
                comment: (number, body) => {
                    markMutation();
                    return inputPort.comment(number, body);
                },
                deleteComment: (id) => {
                    markMutation();
                    inputPort.deleteComment(id);
                },
                close: (number) => {
                    markMutation();
                    return inputPort.close(number);
                },
            };
            // A throw from the executor rejects, so an unsafe failure still reaches the lock as a rejection.
            return new Promise((resolve) => {
                try {
                    resolve({
                        success: close(port),
                    });
                } catch (error) {
                    if (error instanceof VerifiedSupersessionCompensationError) {
                        resolve({ compensated: error });
                        return;
                    }
                    failureState.unsafe = true;
                    throw error;
                }
            });
        });
    } catch (error) {
        if (failureState.unsafe && attemptedOwner !== undefined) {
            throw new Error(
                `${errorMessage(error)}; PR #${number} ${operation} preserved lock owner ${attemptedOwner}: ` +
                    `pnpm deliver --recover-lock ${number} --owner ${attemptedOwner}`,
                { cause: error }
            );
        }
        throw error;
    }
    if ('compensated' in outcome) {
        throwWithCompensation(outcome.compensated.refusal, []);
    }
    inputPort.log(outcome.success);
    return outcome.success;
}

function supersedeOpenPullRequest(
    oldNumber: number,
    expectedHead: string,
    replacementNumber: number,
    replacement: SupersededPullRequest,
    before: SupersededPullRequest,
    markers: MarkerPair,
    coveredFindings: readonly LineageFinding[],
    stackedParentProof: StackedParentProof | undefined,
    staleLineageRecovery: StaleLineageRecovery | undefined,
    assertStaleLineageRecoveryCurrent: (() => void) | undefined,
    port: SupersedePullRequestPort
): void {
    const staleComments =
        staleLineageRecovery &&
        validatedRecoverableStaleLineageComments(
            before.comments,
            oldNumber,
            replacementNumber,
            markers,
            coveredFindings
        );
    const assertLocalProof = () => {
        assertLocalStackEvidenceCurrent(stackedParentProof, port);
        assertStaleLineageRecoveryCurrent?.();
    };
    const beforeStaleDelete = (afterMarkers: SupersededPullRequest) => {
        assertFindingsUnchanged(oldNumber, coveredFindings, port);
        if (stackedParentProof !== undefined) {
            assertStackedParentProofUnchanged(stackedParentProof, before, port);
            checkedChildBaseRef(afterMarkers, stackedParentProof.parent, false);
            assertFindingsUnchanged(oldNumber, coveredFindings, port);
        }
        assertSupersessionAuthoritiesCurrent(replacement, stackedParentProof, port);
        port.assertCurrentPullRequest(oldNumber, before);
        assertLocalProof();
    };
    closePullRequestWithMarkers(oldNumber, expectedHead, before, markers, port, {
        assertLocalProof,
        beforeMarkers: () => {
            if (stackedParentProof !== undefined) {
                assertStackedParentProofUnchanged(stackedParentProof, before, port);
                assertFindingsUnchanged(oldNumber, coveredFindings, port);
            }
            assertSupersessionAuthoritiesCurrent(replacement, stackedParentProof, port);
        },
        staleRecovery: staleComments ? { expectedStale: staleComments, beforeStaleDelete } : undefined,
        beforeClose: (markerIds) => {
            assertFindingsUnchanged(oldNumber, coveredFindings, port);
            if (stackedParentProof !== undefined) {
                assertStackedParentProofUnchanged(stackedParentProof, before, port);
                const beforeClose = port.inspect(oldNumber);
                assertStableOpen(beforeClose, oldNumber, expectedHead, before.base);
                checkedChildBaseRef(beforeClose, stackedParentProof.parent, false);
                if (JSON.stringify(closureMarkerIds(beforeClose, oldNumber, markers)) !== JSON.stringify(markerIds)) {
                    fail(`PR #${oldNumber} supersession marker identity changed before close; compensating`);
                }
                assertFindingsUnchanged(oldNumber, coveredFindings, port);
            }
            assertSupersessionAuthoritiesCurrent(replacement, stackedParentProof, port);
        },
        afterClose: (verified, markerIds, closeReceipt) => {
            try {
                assertFinalSupersession(
                    verified,
                    oldNumber,
                    expectedHead,
                    before.base,
                    markers,
                    markerIds,
                    closeReceipt
                );
                if (stackedParentProof !== undefined) {
                    assertStackedParentProofUnchanged(stackedParentProof, verified, port);
                    assertFinalSupersession(
                        port.inspect(oldNumber),
                        oldNumber,
                        expectedHead,
                        before.base,
                        markers,
                        markerIds,
                        closeReceipt
                    );
                    assertFindingsUnchanged(oldNumber, coveredFindings, port);
                }
                assertSupersessionAuthoritiesCurrent(replacement, stackedParentProof, port);
            } catch (error) {
                if (stackedParentProof !== undefined) {
                    fail(
                        `stacked supersession authority is ambiguous after closing PR #${oldNumber}: ${errorMessage(error)}`
                    );
                }
                throw error;
            }
        },
    });
}

export function supersedePullRequest(
    oldNumber: number,
    expectedHead: string,
    replacementNumber: number,
    lineage: FindingLineage,
    authorNodeId: string,
    port: SupersedePullRequestPort,
    supersededParentNumber?: number,
    parentReplacementNumber?: number,
    staleLineageRecovery?: StaleLineageRecovery,
    assertStaleLineageRecoveryCurrent?: () => void
): string {
    if (!isAuthorBotNodeId(authorNodeId)) {
        fail(`authenticated author actor ${authorNodeId} is not ${AUTHOR_BOT_NODE_ID}`);
    }
    if (oldNumber === replacementNumber) {
        fail('replacement pull request must differ from the old pull request');
    }
    assertLineageBinding(lineage, oldNumber, replacementNumber);
    const coveredFindings = lineageFindings(oldNumber, port);
    assertFindingLineage(lineage, coveredFindings);
    const before = port.inspect(oldNumber);
    const replacement = port.inspect(replacementNumber);
    assertOldBinding(before, oldNumber, expectedHead);
    const markers: MarkerPair = [
        { body: expectedReceiptBody(before, replacementNumber, expectedHead), label: RECEIPT_LABEL },
        { body: renderFindingLineage(lineage), label: LINEAGE_LABEL },
    ];
    if (staleLineageRecovery !== undefined && before.state !== PR_STATE.OPEN) {
        fail(`PR #${oldNumber} stale finding lineage recovery requires an open pull request`);
    }
    const completedReplay = before.state === PR_STATE.CLOSED;
    const replayBinding =
        completedReplay && replacement.base !== before.base ? completedParentBinding(before) : undefined;
    if (completedReplay && replayBinding === undefined) {
        assertCompletedSupersession(before, oldNumber, expectedHead, before.base, markers);
    }
    if (!completedReplay) {
        assertOpen(before, oldNumber);
    }
    const stackedParentProof = assertReplacement(
        replacement,
        replacementNumber,
        before,
        supersededParentNumber,
        port,
        parentReplacementNumber,
        completedReplay,
        replayBinding
    );
    if (stackedParentProof !== undefined) {
        markers.push(stackedParentMarker(stackedParentProof));
    }
    if (before.state === PR_STATE.CLOSED) {
        if (stackedParentProof !== undefined) {
            assertCompletedSupersession(before, oldNumber, expectedHead, before.base, markers);
            const completed = port.inspect(oldNumber);
            assertCompletedSupersession(completed, oldNumber, expectedHead, before.base, markers);
            checkedChildBaseRef(completed, stackedParentProof.parent, true);
            assertFindingsUnchanged(oldNumber, coveredFindings, port);
        }
        assertSupersessionAuthoritiesCurrent(replacement, stackedParentProof, port);
        port.assertCurrentPullRequest(oldNumber, before);
        assertLocalStackEvidenceCurrent(stackedParentProof, port);
        return logSupersessionSuccess(oldNumber, replacementNumber, port);
    }
    supersedeOpenPullRequest(
        oldNumber,
        expectedHead,
        replacementNumber,
        replacement,
        before,
        markers,
        coveredFindings,
        stackedParentProof,
        staleLineageRecovery,
        assertStaleLineageRecoveryCurrent,
        port
    );
    return logSupersessionSuccess(oldNumber, replacementNumber, port);
}

export function closePullRequestWithMarkers(
    number: number,
    expectedHead: string,
    before: SupersededPullRequest,
    markers: readonly MarkerSpec[],
    port: SupersedePullRequestPort,
    checks: {
        assertLocalProof?: () => void;
        beforeMarkers?: () => void;
        staleRecovery?: StaleRecoveryChecks<SupersededPullRequest>;
        beforeClose: (markerIds: string[]) => void;
        afterClose: (verified: SupersededPullRequest, markerIds: string[], receipt: PullRequestCloseReceipt) => void;
    }
): void {
    if (markers.length === 0) {
        fail('closure requires at least one public marker');
    }
    const transaction: CommentTransaction = { markers, attempts: 0, created: [] };
    let closeAttempted = false;
    let closeReceipt: PullRequestCloseReceipt | undefined;
    let staleDeletionAttempted = false;
    try {
        let initial = before.comments;
        if (checks.staleRecovery !== undefined) {
            initial = partitionExpectedStaleComments(before.comments, checks.staleRecovery.expectedStale).remaining;
        }
        checks.beforeMarkers?.();
        for (const marker of markers) {
            ensureMarker(number, marker, initial, transaction, port, checks.assertLocalProof);
        }
        const afterMarkers = port.inspect(number);
        assertStableOpen(afterMarkers, number, expectedHead, before.base);
        let ready = afterMarkers;
        if (checks.staleRecovery !== undefined) {
            ready = cleanupStaleLineage(number, afterMarkers, checks.staleRecovery, {
                validateRemaining: (remaining) => {
                    validatedCommentMarkers(remaining, markers);
                    for (const marker of markers) {
                        requireOneOrMoreCommentMarker(remaining, marker, markers, number);
                    }
                },
                markAttempted: () => {
                    staleDeletionAttempted = true;
                },
                assertLocalProof: checks.assertLocalProof,
                deleteComment: port.deleteComment,
                reinspect: () => {
                    const next = port.inspect(number);
                    assertStableOpen(next, number, expectedHead, before.base);
                    return next;
                },
            });
        }
        for (const marker of markers) {
            convergeCommentMarkers(number, marker, ready, markers, port, checks.assertLocalProof);
        }
        const converged = port.inspect(number);
        assertStableOpen(converged, number, expectedHead, before.base);
        const markerIds = closureMarkerIds(converged, number, markers);
        checks.beforeClose(markerIds);
        port.assertCurrentPullRequest(number, before);
        checks.assertLocalProof?.();
        closeAttempted = true;
        const closeResult = port.close(number);
        assertCloseReceipt(closeResult);
        closeReceipt = closeResult;
        const verified = port.inspect(number);
        checks.afterClose(verified, markerIds, closeReceipt);
        port.assertCurrentPullRequest(number, verified);
        checks.assertLocalProof?.();
    } catch (error) {
        compensateSupersession(
            number,
            before,
            transaction,
            closeAttempted,
            closeReceipt,
            staleDeletionAttempted,
            port,
            error
        );
    }
}

function logSupersessionSuccess(oldNumber: number, replacementNumber: number, port: SupersedePullRequestPort): string {
    const success = `pull-request-superseded:${oldNumber}:${replacementNumber}`;
    port.log(success);
    return success;
}

/** Posts `spec` unless the pull request already carries it, recording the attempt before the write. */
function ensureMarker(
    number: number,
    spec: MarkerSpec,
    comments: IssueComment[],
    transaction: CommentTransaction,
    port: SupersedePullRequestPort,
    assertLocalProof?: () => void
): void {
    if (findReusableComment(comments, spec, transaction.markers) !== undefined) {
        return;
    }
    assertLocalProof?.();
    transaction.attempts += 1;
    const added = port.comment(number, spec.body);
    const id = assertCommentReceipt(added, commentClientMutationId(number, spec.body));
    assertCommentBody(added, spec.body);
    transaction.created.push({ spec, id });
}

function assertReplacement(
    value: SupersededPullRequest,
    number: number,
    old: SupersededPullRequest,
    supersededParentNumber: number | undefined,
    port: SupersedePullRequestPort,
    parentReplacementNumber?: number,
    completedReplay = false,
    replayBinding?: CompletedParentBinding
): StackedParentProof | undefined {
    assertReplacementIdentityAndMerge(value, number, old);
    if (value.base === old.base) {
        if (parentReplacementNumber !== undefined) {
            fail('parent replacement requires a cross-base superseded parent');
        }
        return undefined;
    }
    if (supersededParentNumber === undefined) {
        fail(`replacement PR #${number} does not target ${old.base}`);
    }
    return inspectStackedParentProof(
        old,
        value,
        supersededParentNumber,
        port,
        parentReplacementNumber,
        completedReplay,
        replayBinding
    );
}
