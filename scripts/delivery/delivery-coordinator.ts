import {
    dispatchRequiredLedgerMeasurement,
    LedgerMeasurementDispatchRequired,
    sweepLedgerMeasurementRefsAfterDelivery,
    type LedgerMeasurementCoordination,
} from '../deliverLedgerMeasurement.ts';
import { ledgerMeasurementRefShellPort } from '../deliverLedgerMeasurementShell.ts';
import { refreshCommitGraph, trustedDeliveryGitEnv } from '../deliveryGit.ts';
import { type ManualTestReport } from '../deliveryReceipt.ts';
import {
    classifiedDeliveryPort,
    classifyDeliveryTarget,
    retryDeliveryClassification,
    type DeliveryPair,
    type DeliveryWriteMarkers,
} from '../deliveryRemoteInspection.ts';
import {
    AUTHOR_BOT_NODE_ID,
    AUTHOR_MINT_PERMISSIONS,
    DELIVER_AUTHOR_WORKFLOW_MINT_PERMISSIONS,
    assertRequiredRepository,
    authenticateRole,
    authenticateTrackerAuthor,
    githubAuthorizationGitEnv,
    isAuthorBotNodeId,
    resolvePrimaryRoot,
    spawnCapture,
    spawnRun,
} from '../githubAppIdentity.ts';
import { captureDeliveredLane, removeDeliveredLane } from '../lane-removal/removal.ts';
import { sanitizeFailureReason } from '../laneRemovalOwnership.ts';
import { fail, PR_STATE } from '../prContract.ts';
import { type PullRequestRemoteMutationBoundary, withPullRequestMutationLock } from '../pullRequestMutationLock.ts';
import { shellPort as trackerIssueShellPort } from '../reconcileTrackerIssue.ts';
import { completeTrackerIssue, type ReconcileTrackerIssuePort } from '../trackerIssueReconciliation.ts';

import {
    type DeliveryAuthentication,
    type DeliveryCoordinatorDependencies,
    type PullRequestSnapshot,
    type ShellRunner,
} from './contracts.ts';
import { deliverPullRequest } from './delivery-flow.ts';
import { shellPort } from './shell-port.ts';

function deliveryCommandEnvironment(command: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    if (command === 'git') {
        return trustedDeliveryGitEnv(env);
    }
    return env;
}

function deliveryCaptureOptions(
    command: string,
    env: NodeJS.ProcessEnv,
    cwd: string,
    trim: boolean | undefined
): { env: NodeJS.ProcessEnv; cwd: string; trim?: boolean } {
    const options: { env: NodeJS.ProcessEnv; cwd: string; trim?: boolean } = {
        env: deliveryCommandEnvironment(command, env),
        cwd,
    };
    if (trim === false) {
        options.trim = false;
    }
    return options;
}

function defaultDeliveryCoordinatorDependencies(cwd: string): DeliveryCoordinatorDependencies {
    return {
        primaryRoot: () => resolvePrimaryRoot(),
        prepareCleanup: (primaryRoot, snapshot) => {
            const shell = {
                capture: (command: string, args: string[], options?: { preserveStdout?: true }) =>
                    spawnCapture(command, args, {
                        cwd: primaryRoot,
                        env: githubAuthorizationGitEnv(),
                        trim: options?.preserveStdout !== true,
                    }),
                run: (command: string, args: string[]) =>
                    spawnRun(command, args, {
                        cwd: primaryRoot,
                        env: githubAuthorizationGitEnv(),
                    }),
            };
            const lane = captureDeliveredLane(primaryRoot, snapshot, shell);
            return () => removeDeliveredLane(primaryRoot, lane, shell);
        },
        reportCleanupFailure: (message) => console.error(message),
        refreshCommitGraph,
        serializeDelivery: withPullRequestMutationLock,
        authenticateAuthor: (primaryRoot, permissions) =>
            authenticateRole({ primaryRoot, role: 'author', permissions }),
        authenticateTracker: (primaryRoot) => authenticateTrackerAuthor({ primaryRoot }),
        repositoryName: (session, primaryRoot) =>
            spawnCapture('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
                env: session.env,
                cwd: primaryRoot,
            }),
        deliveryPort: (repository, authentication, primaryRoot, writes) => {
            const shell: ShellRunner = {
                capture: (command, args, options) =>
                    spawnCapture(
                        command,
                        args,
                        deliveryCaptureOptions(command, authentication.session.env, primaryRoot, options?.trim)
                    ),
                run: (command, args) =>
                    spawnRun(command, args, {
                        env: deliveryCommandEnvironment(command, authentication.session.env),
                        cwd: primaryRoot,
                    }),
            };
            return shellPort(repository, shell, {
                mergeCapture: (command, args) =>
                    spawnCapture(command, args, { env: authentication.session.env, cwd: primaryRoot }),
                gitToken: authentication.minted.token,
                helperDir: authentication.session.configDir,
                primaryRoot,
                ...writes,
            });
        },
        ledgerMeasurementRefPort: (repository, authentication, primaryRoot) => {
            const ghEnv = authentication.session.env;
            const gitEnv = trustedDeliveryGitEnv(ghEnv);
            return ledgerMeasurementRefShellPort(repository, {
                capture: (command, args) =>
                    spawnCapture(command, args, { env: command === 'git' ? gitEnv : ghEnv, cwd: primaryRoot }),
            });
        },
        trackerPort: (session) => trackerIssueShellPort(session, cwd),
        completeIssue: completeTrackerIssue,
        deliver: deliverPullRequest,
    };
}

function markTrackerMutationAttempts(
    port: ReconcileTrackerIssuePort,
    markRemoteMutationAttempt: PullRequestRemoteMutationBoundary['markRemoteMutationAttempt']
): ReconcileTrackerIssuePort {
    return {
        ...port,
        update: (number, input) => {
            markRemoteMutationAttempt();
            return port.update(number, input);
        },
        comment: (number, body) => {
            markRemoteMutationAttempt();
            return port.comment(number, body);
        },
    };
}

/** A write that throws stays counted: nothing here can tell a refusal from a lost answer. */
function countLedgerMeasurementWrites(
    dependencies: DeliveryCoordinatorDependencies,
    writes: DeliveryWriteMarkers
): LedgerMeasurementCoordination<DeliveryAuthentication> {
    const refPort = dependencies.ledgerMeasurementRefPort;
    if (refPort === undefined) {
        return dependencies;
    }
    const counted = <Result>(write: () => Result): Result => {
        writes.markRemoteMutationAttempt();
        const result = write();
        writes.markRemoteMutationSettled();
        return result;
    };
    return {
        ...dependencies,
        ledgerMeasurementRefPort: (repository, authentication, primaryRoot) => {
            const port = refPort(repository, authentication, primaryRoot);
            return {
                ...port,
                createRef: (ref, sha) => counted(() => port.createRef(ref, sha)),
                deleteRef: (ref) => counted(() => port.deleteRef(ref)),
                dispatch: (branch, head) => counted(() => port.dispatch(branch, head)),
            };
        },
    };
}

type LocalCleanup = { kind: 'bound'; remove: () => void } | { kind: 'pending'; reason: string } | { kind: 'disabled' };

function prepareLocalCleanup(
    dependencies: DeliveryCoordinatorDependencies,
    primaryRoot: string,
    snapshot: PullRequestSnapshot,
    classification: ReturnType<typeof classifyDeliveryTarget>
): LocalCleanup {
    if (dependencies.prepareCleanup === undefined) {
        return { kind: 'disabled' };
    }
    if (classification.kind !== 'open') {
        return { kind: 'pending', reason: 'no same-attempt lane binding' };
    }
    try {
        return { kind: 'bound', remove: dependencies.prepareCleanup(primaryRoot, snapshot) };
    } catch (error) {
        return { kind: 'pending', reason: sanitizeFailureReason(error) };
    }
}

function trackSuccessfulMerge(port: ReturnType<typeof classifiedDeliveryPort>, number: number) {
    const merge: { head: string | undefined; snapshot: PullRequestSnapshot | undefined } = {
        head: undefined,
        snapshot: undefined,
    };
    const trackedPort = {
        ...port,
        merge: (...args: Parameters<typeof port.merge>) => {
            port.merge(...args);
            merge.head = args[1].head;
        },
        pullRequest: (requestedNumber: number) => {
            const snapshot = port.pullRequest(requestedNumber);
            if (requestedNumber === number && merge.head !== undefined && snapshot.state === PR_STATE.MERGED) {
                merge.snapshot = snapshot;
            }
            return snapshot;
        },
    };
    return { merge, trackedPort };
}

function proveLocalCleanup(
    cleanup: LocalCleanup,
    merge: ReturnType<typeof trackSuccessfulMerge>['merge'],
    snapshot: PullRequestSnapshot,
    number: number,
    verifiedHead: string
): LocalCleanup {
    if (
        cleanup.kind === 'bound' &&
        (merge.head !== verifiedHead ||
            snapshot.number !== number ||
            merge.snapshot?.number !== number ||
            merge.snapshot.headRefOid !== snapshot.headRefOid ||
            merge.snapshot.headRefOid !== verifiedHead ||
            merge.snapshot.headRefName !== snapshot.headRefName ||
            merge.snapshot.isCrossRepository !== false)
    ) {
        return { kind: 'pending', reason: 'no matching same-attempt successful merge' };
    }
    return cleanup;
}

function finishLocalDelivery(
    result: LocalCleanup,
    dependencies: DeliveryCoordinatorDependencies,
    primaryRoot: string
): void {
    // Cleanup is local follow-up work. A retained lane must never turn a completed merge into failure.
    if (result.kind === 'bound') {
        try {
            result.remove();
        } catch (error) {
            dependencies.reportCleanupFailure?.(
                `Delivery completed; local cleanup remains pending: ${sanitizeFailureReason(error)}`
            );
        }
    } else if (result.kind === 'pending') {
        dependencies.reportCleanupFailure?.(`Delivery completed; local cleanup remains pending: ${result.reason}`);
    }
    // Best-effort like cleanup: a busy commit-graph lock or an I/O error must not fail a completed merge.
    if (dependencies.refreshCommitGraph !== undefined) {
        try {
            dependencies.refreshCommitGraph(primaryRoot);
        } catch (error) {
            const firstLine = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';
            dependencies.reportCleanupFailure?.(`Delivery completed; the commit-graph refresh failed: ${firstLine}`);
        }
    }
}

export async function coordinateDelivery(
    number: number,
    dependencies: DeliveryCoordinatorDependencies = defaultDeliveryCoordinatorDependencies(process.cwd()),
    manualTestReport?: ManualTestReport
): Promise<void> {
    const primaryRoot = dependencies.primaryRoot();
    const result = await dependencies.serializeDelivery(primaryRoot, number, (boundary) => {
        async function deliverAttempt(
            writes: DeliveryWriteMarkers,
            observedPair?: DeliveryPair
        ): Promise<LocalCleanup> {
            let authorAuth = await dependencies.authenticateAuthor(primaryRoot, AUTHOR_MINT_PERMISSIONS);
            let trackerAuth: DeliveryAuthentication | undefined;
            try {
                const repository = dependencies.repositoryName(authorAuth.session, primaryRoot);
                assertRequiredRepository(repository);
                const classificationPort = dependencies.deliveryPort(repository, authorAuth, primaryRoot, writes);
                classificationPort.fetch(number);
                const mergeSnapshot = classificationPort.pullRequest(number);
                const classification = classifyDeliveryTarget(primaryRoot, mergeSnapshot, observedPair);
                if (classification.workflow) {
                    const ordinary = authorAuth;
                    authorAuth = await dependencies.authenticateAuthor(
                        primaryRoot,
                        DELIVER_AUTHOR_WORKFLOW_MINT_PERMISSIONS
                    );
                    ordinary.session.dispose();
                }
                if (!isAuthorBotNodeId(authorAuth.minted.actorNodeId)) {
                    fail(`minted actor ${authorAuth.minted.actorNodeId} is not ${AUTHOR_BOT_NODE_ID}`);
                }
                const authenticatedTracker = await dependencies.authenticateTracker(primaryRoot);
                trackerAuth = authenticatedTracker;
                const trackerPort = markTrackerMutationAttempts(
                    dependencies.trackerPort(authenticatedTracker.session),
                    writes.markRemoteMutationAttempt
                );
                const ledger = countLedgerMeasurementWrites(dependencies, writes);
                const cleanup = prepareLocalCleanup(dependencies, primaryRoot, mergeSnapshot, classification);
                const deliveryPort = classifiedDeliveryPort(
                    number,
                    primaryRoot,
                    classification,
                    dependencies.deliveryPort(repository, authorAuth, primaryRoot, writes)
                );
                const { merge, trackedPort } = trackSuccessfulMerge(deliveryPort, number);
                let verifiedHead: string;
                try {
                    verifiedHead = dependencies.deliver(
                        number,
                        trackedPort,
                        {
                            complete: (issueNumber) =>
                                dependencies.completeIssue(
                                    issueNumber,
                                    authenticatedTracker.minted.actorNodeId,
                                    trackerPort
                                ),
                        },
                        writes.markRemoteMutationKnownAbsent,
                        manualTestReport
                    );
                } catch (error) {
                    if (!(error instanceof LedgerMeasurementDispatchRequired)) {
                        throw error;
                    }
                    return await dispatchRequiredLedgerMeasurement(error, repository, primaryRoot, ledger);
                }
                sweepLedgerMeasurementRefsAfterDelivery(verifiedHead, repository, authorAuth, primaryRoot, ledger);
                return proveLocalCleanup(cleanup, merge, mergeSnapshot, number, verifiedHead);
            } finally {
                trackerAuth?.session.dispose();
                authorAuth.session.dispose();
            }
        }

        return retryDeliveryClassification(deliverAttempt, boundary, number);
    });
    finishLocalDelivery(result, dependencies, primaryRoot);
}
