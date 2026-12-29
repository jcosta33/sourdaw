import { runCleanup } from '../cleanupLanes.ts';
import {
    dispatchRequiredLedgerMeasurement,
    LedgerMeasurementDispatchRequired,
    sweepLedgerMeasurementRefsAfterDelivery,
} from '../deliverLedgerMeasurement.ts';
import { ledgerMeasurementRefShellPort } from '../deliverLedgerMeasurementShell.ts';
import { refreshCommitGraph, trustedDeliveryGitEnv } from '../deliveryGit.ts';
import {
    AUTHOR_BOT_NODE_ID,
    AUTHOR_MINT_PERMISSIONS,
    DELIVER_AUTHOR_WORKFLOW_MINT_PERMISSIONS,
    authorWorkflowWriteRequired,
    assertRequiredRepository,
    authenticateRole,
    authenticateTrackerAuthor,
    isAuthorBotNodeId,
    resolvePrimaryRoot,
    spawnCapture,
    spawnRun,
} from '../githubAppIdentity.ts';
import { fail } from '../prContract.ts';
import { type PullRequestRemoteMutationBoundary, withPullRequestMutationLock } from '../pullRequestMutationLock.ts';
import { shellPort as trackerIssueShellPort } from '../reconcileTrackerIssue.ts';
import { completeTrackerIssue, type ReconcileTrackerIssuePort } from '../trackerIssueReconciliation.ts';

import { type DeliveryAuthentication, type DeliveryCoordinatorDependencies, type ShellRunner } from './contracts.ts';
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
        cleanupAfterDelivery: async (primaryRoot, head) => {
            await runCleanup(primaryRoot, head);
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
        deliveryPort: (repository, authentication, primaryRoot, markRemoteMutationAttempt) => {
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
                markRemoteMutationAttempt,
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

export async function coordinateDelivery(
    number: number,
    dependencies: DeliveryCoordinatorDependencies = defaultDeliveryCoordinatorDependencies(process.cwd())
): Promise<void> {
    const primaryRoot = dependencies.primaryRoot();
    const deliveredHead = await dependencies.serializeDelivery(
        primaryRoot,
        number,
        async ({ markRemoteMutationAttempt, markRemoteMutationKnownAbsent }) => {
            let authorAuth = await dependencies.authenticateAuthor(primaryRoot, AUTHOR_MINT_PERMISSIONS);
            let trackerAuth: DeliveryAuthentication | undefined;
            try {
                const repository = dependencies.repositoryName(authorAuth.session, primaryRoot);
                assertRequiredRepository(repository);
                // The snapshot read itself needs a session token, so delivery authenticates
                // ordinarily first and classifies the pull request's committed merge diff
                // afterwards: GitHub refuses a merge whose diff changes workflows unless the
                // merging token carries workflows write. The derivation is fixed here, never
                // caller input, and runs before any remote mutation.
                const classificationPort = dependencies.deliveryPort(
                    repository,
                    authorAuth,
                    primaryRoot,
                    markRemoteMutationAttempt
                );
                classificationPort.fetch();
                const mergeSnapshot = classificationPort.pullRequest(number);
                if (authorWorkflowWriteRequired(primaryRoot, mergeSnapshot.baseRefOid, mergeSnapshot.headRefOid)) {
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
                    markRemoteMutationAttempt
                );
                try {
                    dependencies.deliver(
                        number,
                        dependencies.deliveryPort(repository, authorAuth, primaryRoot, markRemoteMutationAttempt),
                        {
                            complete: (issueNumber) =>
                                dependencies.completeIssue(
                                    issueNumber,
                                    authenticatedTracker.minted.actorNodeId,
                                    trackerPort
                                ),
                        },
                        markRemoteMutationKnownAbsent
                    );
                } catch (error) {
                    if (!(error instanceof LedgerMeasurementDispatchRequired)) {
                        throw error;
                    }
                    return await dispatchRequiredLedgerMeasurement(error, repository, primaryRoot, dependencies);
                }
                sweepLedgerMeasurementRefsAfterDelivery(
                    mergeSnapshot.headRefOid,
                    repository,
                    authorAuth,
                    primaryRoot,
                    dependencies
                );
                return mergeSnapshot.headRefOid;
            } finally {
                trackerAuth?.session.dispose();
                authorAuth.session.dispose();
            }
        }
    );
    // Cleanup is local follow-up work. A retained lane must never turn a completed merge into failure.
    if (dependencies.cleanupAfterDelivery !== undefined) {
        try {
            await dependencies.cleanupAfterDelivery(primaryRoot, deliveredHead);
        } catch {
            dependencies.reportCleanupFailure?.(
                'Delivery completed; lane cleanup is pending. Inspect pnpm lane:cleanup --status and worker-error.log.'
            );
        }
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
