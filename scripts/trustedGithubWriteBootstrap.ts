#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    accessSync,
    constants,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The environment names the launcher hands each runner. They are spelled here rather than imported
 * because the launcher compares only its own file with the pinned blob: any working-tree module it
 * imported would be evaluated, unchecked, before that comparison. The runners read the same names
 * from `prContract.ts`, and the spec holds the two spellings equal.
 */
export const TRUSTED_PRIMARY_ROOT_ENV = 'SOURDAW_TRUSTED_PRIMARY_ROOT';
export const TRUSTED_COMMON_DIR_ENV = 'SOURDAW_TRUSTED_COMMON_DIR';
export const TRUSTED_GIT_PATH_ENV = 'SOURDAW_TRUSTED_GIT_PATH';
export const TRUSTED_GH_PATH_ENV = 'SOURDAW_TRUSTED_GH_PATH';
export const TRUSTED_PS_PATH_ENV = 'SOURDAW_TRUSTED_PS_PATH';
export const TRUSTED_POWERSHELL_PATH_ENV = 'SOURDAW_TRUSTED_POWERSHELL_PATH';
export const TRUSTED_ORIGIN_COMMIT_ENV = 'SOURDAW_TRUSTED_ORIGIN_COMMIT';
export const TRUSTED_GATE_WORKFLOW_ENV = 'SOURDAW_TRUSTED_GATE_WORKFLOW';

export type TrustedGithubWriteCommand =
    | 'deliver'
    | 'issue:claim'
    | 'issue:release'
    | 'issue:migrate-status'
    | 'issue:handback'
    | 'issue:reconcile'
    | 'session-board'
    | 'lane:publish'
    | 'lane:sync-parent'
    | 'pr:supersede'
    | 'review:accept'
    | 'review:publish'
    | 'review:publish:recover'
    | 'review:repair'
    | 'review:confirm'
    | 'review:resolve'
    | 'review:shadow-status'
    | 'pr:retire'
    | 'ruleset:harden'
    | 'branch:prune'
    | 'release:cut';

export const BOOTSTRAP_PATH = 'scripts/trustedGithubWriteBootstrap.ts';
export const HEALTH_GATES_WORKFLOW_PATH = '.github/workflows/health-gates.yml';

export type TrustedLauncherBinding = {
    primaryRoot: string;
    commonDir: string;
    gitPath: string;
    ghPath: string;
    psPath?: string;
    powershellPath?: string;
    pnpmPath?: string;
};

/**
 * What the health-gates workflow says about one job, carried to the gate unresolved. A `name` is
 * whatever the workflow declares — absent, null, a string, or something that is not a name at all —
 * because deciding what a declaration means is the gate's rule to apply, not the launcher's.
 * `strategy` crosses for the same reason: a matrix name inside a called workflow is only derivable
 * from the matrix values the workflow declares, and substituting them is the gate's rule too.
 */
export type TrustedWorkflowJob = { name?: unknown; needs?: unknown; uses?: unknown; strategy?: unknown };

/**
 * A workflow a gated job calls, read at the same pinned commit and carried the same way: its declared
 * `name` and its jobs, unresolved. GitHub reports a called workflow's jobs as one check per inner job
 * named `<caller job name> / <inner job name>`, so the gate cannot derive the gating set without it.
 */
export type TrustedCalledWorkflow =
    { name?: unknown; jobs: Record<string, TrustedWorkflowJob> } | { unreadable: string };

export type TrustedGateWorkflow =
    | { jobs: Record<string, TrustedWorkflowJob>; called: Record<string, TrustedCalledWorkflow> }
    | { unreadable: string };

export type TrustedSourceSnapshot = {
    commit: string;
    sources: ReadonlyMap<string, string>;
    launcher?: TrustedLauncherBinding;
    gateWorkflow?: TrustedGateWorkflow;
};

type TrustedSourcePort = {
    resolveOriginMain: () => string;
    readOriginSource: (commit: string, path: string) => string;
    executeSnapshot: (
        command: TrustedGithubWriteCommand,
        args: string[],
        snapshot: TrustedSourceSnapshot
    ) => Promise<number>;
};

type SnapshotRunner = (
    entryPath: string,
    runner: string,
    args: string[],
    snapshot: TrustedSourceSnapshot,
    command: TrustedGithubWriteCommand
) => Promise<number>;

/**
 * These commands fence their lock owner on the process identity that holds it, so the launcher must
 * put the whole command tree in one process group: a surviving child is then what keeps the fence
 * live, and recovery can prove the crashed owner gone.
 */
function commandFencesItsLockOwner(command: TrustedGithubWriteCommand | undefined): boolean {
    return (
        command === 'deliver' ||
        command === 'pr:supersede' ||
        command === 'pr:retire' ||
        command === 'review:repair' ||
        command === 'review:confirm' ||
        command === 'review:accept' ||
        command === 'review:publish' ||
        command === 'review:publish:recover'
    );
}

export function trustedSnapshotRunsDetached(
    command: TrustedGithubWriteCommand,
    platform: NodeJS.Platform = process.platform
): boolean {
    return platform !== 'win32' && commandFencesItsLockOwner(command);
}

export function trustedSnapshotSignalTarget(
    pid: number,
    detached: boolean,
    platform: NodeJS.Platform = process.platform
): number {
    return detached && platform !== 'win32' ? -pid : pid;
}

export function forwardTrustedSnapshotSignal(
    pid: number,
    detached: boolean,
    platform: NodeJS.Platform,
    signal: NodeJS.Signals,
    send: (target: number, signal: NodeJS.Signals) => void = (target, forwardedSignal) =>
        process.kill(target, forwardedSignal)
): void {
    try {
        send(trustedSnapshotSignalTarget(pid, detached, platform), signal);
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
            return;
        }
        throw error;
    }
}

const prContractSources = ['scripts/prContract.ts', 'scripts/guardFailureReceipt.ts'] as const;
const proofs = ['scripts/deliverGithubRest.ts', 'scripts/healthGateProvenance.ts', 'scripts/pullRequestReviewState.ts'];
const reviewPublicationCoreSources = [
    ...proofs,
    'scripts/reviewCommentDiffPreflight.ts',
    'scripts/reviewDocumentParser.ts',
    'scripts/reviewDossier.ts',
    'scripts/reviewGeneralDossier.ts',
    'scripts/reviewDossierBindings.ts',
    'scripts/reviewDossierReassessed.ts',
    'scripts/reviewDossierChain.ts',
    'scripts/evidenceSafety.ts',
    'scripts/canonicalRecord.ts',
    'scripts/reviewDossierPublication.ts',
    'scripts/reviewStructuralAdmission.ts',
    'scripts/reviewDossierViews.ts',
    'scripts/reviewerModelDiversity.ts',
    'scripts/reviewRiskPolicy.ts',
    'scripts/savedProjectStatePaths.ts',
] as const;
const reviewPublicationVerificationSources = [
    'scripts/reviewPublicationRemoteInspection.ts',
    ...['scripts/reviewPublicationBinding.ts', 'scripts/reviewApprovalAuthorization.ts'],
    'scripts/reviewFreshAdmission.ts',
    'scripts/reviewGeneralPublication.ts',
    ...['scripts/prepareReview.ts', 'scripts/reviewBundleRecovery.ts'],
    'scripts/reviewBundleLocator.ts',
    'scripts/pullRequestMutationLock.ts',
    'scripts/githubAppIdentity.ts',
    'scripts/tokenBearingChildPlacement.ts',
    'scripts/isolatedGitTransport.ts',
    ...prContractSources,
    'scripts/reviewApprovalFormat.ts',
    'scripts/reviewApprovalContext.ts',
    'scripts/reviewPolicyMarker.ts',
    'scripts/stackedLanes.ts',
    'scripts/laneStackForkMarkers.ts',
    'scripts/reviewDiffSummary.ts',
    'scripts/wasm-artifacts.ts',
    'scripts/wasmToolchainPins.ts',
    'scripts/workspaceManifestFingerprint.ts',
] as const;

const diffReportSources = ['scripts/reviewDiffSummary.ts', 'scripts/prSizeMeasurement.ts', 'scripts/uniqueKeyJson.ts'];

export const trustedDependencyGraphs: Record<TrustedGithubWriteCommand, readonly string[]> = {
    'pr:supersede': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/supersedePullRequest.ts',
        'scripts/supersedePullRequestGh.ts',
        'scripts/supersedeStaleLineageRecovery.ts',
        'scripts/stackedLanes.ts',
        'scripts/laneStackForkMarkers.ts',
        'scripts/findingLineage.ts',
        'scripts/pullRequestMutationLock.ts',
        'scripts/reviewRepair.ts',
        'scripts/canonicalRecord.ts',
        'scripts/evidenceSafety.ts',
        'scripts/githubAppIdentity.ts',
        'scripts/tokenBearingChildPlacement.ts',
        ...prContractSources,
    ],
    deliver: [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/deliverPullRequest.ts',
        'scripts/deliveryReviewAuthorization.ts',
        'scripts/deliverCliArgs.ts',
        'scripts/uniqueKeyJson.ts',
        'scripts/deliveryReceipt.ts',
        ...proofs,
        'scripts/deliverLedgerMeasurement.ts',
        'scripts/deliverLedgerMeasurementShell.ts',
        'scripts/canonicalRecord.ts',
        'scripts/cleanupLaneBookkeeping.ts',
        'scripts/cleanupLanes.ts',
        'scripts/customLanePath.ts',
        'scripts/deliveryGit.ts',
        'scripts/deliveryLockLegacyIncidents.ts',
        'scripts/deliveryRemoteInspection.ts',
        'scripts/e2eServerIdentity.ts',
        'scripts/evidenceSafety.ts',
        'scripts/githubAppIdentity.ts',
        'scripts/tokenBearingChildPlacement.ts',
        'scripts/guardRecoveryProof.ts',
        'scripts/isolatedGitTransport.ts',
        'scripts/laneActivity.ts',
        'scripts/laneOperationProbe.ts',
        'scripts/laneRemovalFetch.ts',
        'scripts/laneRemovalOwnership.ts',
        'scripts/laneRemovalOwnershipStore.ts',
        'scripts/lintLedgerCrossing.ts',
        'scripts/pnpmModulesPreflight.ts',
        ...prContractSources,
        'scripts/processSnapshot.ts',
        'scripts/pullRequestMutationLock.ts',
        'scripts/reconcileTrackerIssue.ts',
        'scripts/recoverDeliveryLock.ts',
        'scripts/removeLane.ts',
        'scripts/resourceGuard.ts',
        'scripts/resourceGuardAdmissionRoot.ts',
        'scripts/resourceGuardBudgets.ts',
        'scripts/resourceGuardCgroup.ts',
        'scripts/resourceGuardDisk.ts',
        'scripts/resourceGuardE2eStop.ts',
        'scripts/resourceGuardLintRecovery.ts',
        'scripts/resourceGuardProcessStart.ts',
        ...['scripts/resourceGuardProcessTree.ts', 'scripts/resourceGuardRecovery.ts'],
        ...['scripts/resourceGuardTestFilterRecovery.ts', 'scripts/resourceGuardStorage.ts'],
        'scripts/reviewBundleLocator.ts',
        'scripts/reviewPolicyMarker.ts',
        'scripts/reviewDiffSummary.ts',
        'scripts/reviewDossier.ts',
        'scripts/reviewGeneralDossier.ts',
        'scripts/reviewDossierBindings.ts',
        'scripts/reviewDossierChain.ts',
        'scripts/reviewDossierReassessed.ts',
        'scripts/reviewDossierViews.ts',
        'scripts/reviewRiskPolicy.ts',
        'scripts/savedProjectStatePaths.ts',
        'scripts/supersessionReceipt.ts',
        'scripts/trackerIssueReconciliation.ts',
        'scripts/wasm-artifacts.ts',
        'scripts/wasmToolchainPins.ts',
        'scripts/workspaceManifestFingerprint.ts',
    ],
    'issue:claim': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/claimTrackerIssue.ts',
        'scripts/issueStatus.ts',
        'scripts/reconcileTrackerIssue.ts',
        'scripts/trackerIssueReconciliation.ts',
        'scripts/githubAppIdentity.ts',
        'scripts/tokenBearingChildPlacement.ts',
        ...prContractSources,
    ],
    'issue:release': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/releaseTrackerIssue.ts',
        'scripts/issueStatus.ts',
        'scripts/claimTrackerIssue.ts',
        'scripts/reconcileTrackerIssue.ts',
        'scripts/trackerIssueReconciliation.ts',
        'scripts/githubAppIdentity.ts',
        'scripts/tokenBearingChildPlacement.ts',
        ...prContractSources,
    ],
    'issue:migrate-status': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/migrateTrackerStatus.ts',
        'scripts/migrateTrackerStatusArgs.ts',
        'scripts/trackerActiveClaimMigration.ts',
        'scripts/trackerStatusMigrationGh.ts',
        'scripts/trackerStatusMigration.ts',
        'scripts/trackerStatusResumeApply.ts',
        'scripts/issueStatus.ts',
        'scripts/claimTrackerIssue.ts',
        'scripts/reconcileTrackerIssue.ts',
        'scripts/trackerIssueReconciliation.ts',
        'scripts/githubAppIdentity.ts',
        'scripts/tokenBearingChildPlacement.ts',
        ...prContractSources,
    ],
    'issue:handback': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/handbackTrackerIssue.ts',
        'scripts/handbackTrackerState.ts',
        'scripts/handbackTrackerAdmission.ts',
        'scripts/handbackDeliveryProof.ts',
        'scripts/trackerIssueHandback.ts',
        'scripts/releaseTrackerIssue.ts',
        'scripts/deliveryReceipt.ts',
        'scripts/canonicalRecord.ts',
        'scripts/evidenceSafety.ts',
        'scripts/uniqueKeyJson.ts',
        'scripts/claimTrackerIssue.ts',
        'scripts/issueStatus.ts',
        'scripts/reconcileTrackerIssue.ts',
        'scripts/trackerIssueReconciliation.ts',
        'scripts/githubAppIdentity.ts',
        'scripts/tokenBearingChildPlacement.ts',
        ...prContractSources,
    ],
    'issue:reconcile': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/reconcileTrackerIssue.ts',
        'scripts/trackerIssueReconciliation.ts',
        'scripts/githubAppIdentity.ts',
        'scripts/tokenBearingChildPlacement.ts',
        ...prContractSources,
    ],
    // prettier-ignore
    'session-board': ['scripts/trustedGithubWriteBootstrap.ts', 'scripts/sessionBoard.ts', 'scripts/sessionBoardGithub.ts',
        'scripts/githubAppIdentity.ts', 'scripts/tokenBearingChildPlacement.ts', ...prContractSources],
    'lane:publish': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/publishLane.ts',
        'scripts/trustedLauncherBinding.ts',
        'scripts/pullRequestReadiness.ts',
        'scripts/sharedGitConfig.ts',
        'scripts/customLanePath.ts',
        'scripts/githubAppIdentity.ts',
        'scripts/tokenBearingChildPlacement.ts',
        'scripts/isolatedGitTransport.ts',
        ...prContractSources,
        'scripts/testInstructionValidation.ts',
        'scripts/stackedLanes.ts',
        'scripts/laneStackForkMarkers.ts',
        ...diffReportSources,
        'scripts/wasm-artifacts.ts',
        'scripts/wasmToolchainPins.ts',
        'scripts/workspaceManifestFingerprint.ts',
    ],
    'lane:sync-parent': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/syncParentLane.ts',
        'scripts/trustedLauncherBinding.ts',
        'scripts/syncParentFailureAccounting.ts',
        'scripts/syncParentFailureManifest.ts',
        'scripts/publishLane.ts',
        'scripts/pullRequestReadiness.ts',
        'scripts/sharedGitConfig.ts',
        'scripts/customLanePath.ts',
        'scripts/githubAppIdentity.ts',
        'scripts/tokenBearingChildPlacement.ts',
        'scripts/isolatedGitTransport.ts',
        ...prContractSources,
        'scripts/testInstructionValidation.ts',
        'scripts/stackedLanes.ts',
        'scripts/laneStackForkMarkers.ts',
        ...diffReportSources,
        'scripts/wasm-artifacts.ts',
        'scripts/wasmToolchainPins.ts',
        'scripts/workspaceManifestFingerprint.ts',
    ],
    'review:accept': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/acceptReview.ts',
        'scripts/reconstructReviewRounds.ts',
        'scripts/reviewRepair.ts',
        'scripts/reviewRoundEscalation.ts',
        'scripts/publishReview.ts',
        'scripts/reviewAfterApproval.ts',
        'scripts/reviewPublicationShellPort.ts',
        'scripts/reviewPublicationEscalation.ts',
        ...reviewPublicationCoreSources,
        ...reviewPublicationVerificationSources,
    ],
    'review:publish': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/publishReview.ts',
        'scripts/reviewAfterApproval.ts',
        'scripts/reviewPublicationShellPort.ts',
        'scripts/reviewPublicationEscalation.ts',
        'scripts/reconstructReviewRounds.ts',
        'scripts/reviewRepair.ts',
        'scripts/reviewRoundEscalation.ts',
        ...reviewPublicationCoreSources,
        ...reviewPublicationVerificationSources,
    ],
    'review:publish:recover': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/recoverPublishReviewLock.ts',
        'scripts/reviewPublicationRecoveryDocument.ts',
        'scripts/reviewPublicationReceiptAdoption.ts',
        'scripts/reviewPublicationRecoveryBinding.ts',
        'scripts/reconstructReviewRounds.ts',
        'scripts/reviewRepair.ts',
        'scripts/reviewRoundEscalation.ts',
        'scripts/publishReview.ts',
        'scripts/reviewAfterApproval.ts',
        'scripts/reviewPublicationShellPort.ts',
        'scripts/reviewPublicationEscalation.ts',
        ...reviewPublicationCoreSources,
        'scripts/reviewPublicationLegacyIncidents.ts',
        'scripts/reviewPublicationRecoveryReceipt.ts',
        ...reviewPublicationVerificationSources,
    ],
    'review:repair': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/repairReviewFinding.ts',
        'scripts/gitAncestry.ts',
        'scripts/reconstructReviewRounds.ts',
        'scripts/reviewBundleLocator.ts',
        'scripts/reviewDossierViews.ts',
        'scripts/reviewRoundEscalation.ts',
        'scripts/reviewRepair.ts',
        'scripts/reviewDossier.ts',
        'scripts/reviewGeneralDossier.ts',
        'scripts/reviewDossierBindings.ts',
        'scripts/reviewDossierReassessed.ts',
        'scripts/reviewDossierChain.ts',
        'scripts/evidenceSafety.ts',
        'scripts/canonicalRecord.ts',
        'scripts/reviewRiskPolicy.ts',
        'scripts/savedProjectStatePaths.ts',
        'scripts/reviewDiffSummary.ts',
        'scripts/wasm-artifacts.ts',
        'scripts/wasmToolchainPins.ts',
        'scripts/workspaceManifestFingerprint.ts',
        'scripts/pullRequestMutationLock.ts',
        'scripts/githubAppIdentity.ts',
        'scripts/tokenBearingChildPlacement.ts',
        ...prContractSources,
    ],
    'review:confirm': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/confirmReviewRepairs.ts',
        'scripts/reviewRepair.ts',
        'scripts/evidenceSafety.ts',
        'scripts/canonicalRecord.ts',
        'scripts/pullRequestMutationLock.ts',
        'scripts/githubAppIdentity.ts',
        'scripts/tokenBearingChildPlacement.ts',
        ...prContractSources,
    ],
    'review:resolve': ['scripts/trustedGithubWriteBootstrap.ts', 'scripts/resolveThread.ts', ...prContractSources],
    'review:shadow-status': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/reviewShadowStatus.ts',
        'scripts/githubAppIdentity.ts',
        'scripts/tokenBearingChildPlacement.ts',
        ...prContractSources,
    ],
    'ruleset:harden': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/rulesetHardening.ts',
        'scripts/canonicalRecord.ts',
        'scripts/githubAppIdentity.ts',
        'scripts/tokenBearingChildPlacement.ts',
        ...prContractSources,
    ],
    'branch:prune': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/pruneRemoteBranches.ts',
        'scripts/pruneRemoteBranchesGithub.ts',
        'scripts/measurementRevisionHolders.ts',
        'scripts/pruneLedgerMeasurementBranches.ts',
        'scripts/pruneSupersededBranches.ts',
        'scripts/supersessionReceipt.ts',
        'scripts/lintLedgerCrossing.ts',
        'scripts/githubAppIdentity.ts',
        'scripts/tokenBearingChildPlacement.ts',
        ...prContractSources,
    ],
    'release:cut': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/cutRelease.ts',
        'scripts/releaseHistory.ts',
        'scripts/releaseVersion.ts',
        'scripts/githubAppIdentity.ts',
        'scripts/tokenBearingChildPlacement.ts',
        ...prContractSources,
    ],
    'pr:retire': [
        'scripts/trustedGithubWriteBootstrap.ts',
        'scripts/retirePullRequest.ts',
        'scripts/retirementRecord.ts',
        'scripts/supersedePullRequest.ts',
        'scripts/supersedePullRequestGh.ts',
        'scripts/supersedeStaleLineageRecovery.ts',
        'scripts/stackedLanes.ts',
        'scripts/laneStackForkMarkers.ts',
        'scripts/findingLineage.ts',
        'scripts/pullRequestMutationLock.ts',
        'scripts/reviewRepair.ts',
        'scripts/evidenceSafety.ts',
        'scripts/canonicalRecord.ts',
        'scripts/githubAppIdentity.ts',
        'scripts/tokenBearingChildPlacement.ts',
        ...prContractSources,
    ],
};

export const commandEntries: Record<TrustedGithubWriteCommand, { path: string; runner: string }> = {
    'pr:supersede': { path: 'scripts/supersedePullRequest.ts', runner: 'runSupersedePullRequestCli' },
    deliver: { path: 'scripts/deliverPullRequest.ts', runner: 'runDeliverCli' },
    'issue:claim': { path: 'scripts/claimTrackerIssue.ts', runner: 'runClaimTrackerIssueCli' },
    'issue:release': { path: 'scripts/releaseTrackerIssue.ts', runner: 'runReleaseTrackerIssueCli' },
    'issue:migrate-status': { path: 'scripts/migrateTrackerStatus.ts', runner: 'runMigrateTrackerStatusCli' },
    'issue:handback': { path: 'scripts/handbackTrackerIssue.ts', runner: 'runHandbackTrackerIssueCli' },
    'issue:reconcile': { path: 'scripts/reconcileTrackerIssue.ts', runner: 'runReconcileTrackerIssueCli' },
    'session-board': { path: 'scripts/sessionBoard.ts', runner: 'runSessionBoardCli' },
    'lane:publish': { path: 'scripts/publishLane.ts', runner: 'runPublishLaneCli' },
    'lane:sync-parent': { path: 'scripts/syncParentLane.ts', runner: 'runSyncParentCli' },
    'review:accept': { path: 'scripts/acceptReview.ts', runner: 'runAcceptReviewCli' },
    'review:publish': { path: 'scripts/publishReview.ts', runner: 'runPublishReviewCli' },
    'review:publish:recover': { path: 'scripts/recoverPublishReviewLock.ts', runner: 'runRecoverPublishReviewLockCli' },
    'review:repair': { path: 'scripts/repairReviewFinding.ts', runner: 'runRepairReviewFindingCli' },
    'review:confirm': { path: 'scripts/confirmReviewRepairs.ts', runner: 'runConfirmReviewRepairsCli' },
    'review:resolve': { path: 'scripts/resolveThread.ts', runner: 'runResolveReviewThreadCli' },
    'review:shadow-status': { path: 'scripts/reviewShadowStatus.ts', runner: 'runReviewShadowStatusCli' },
    'ruleset:harden': { path: 'scripts/rulesetHardening.ts', runner: 'runRulesetHardeningCli' },
    'pr:retire': { path: 'scripts/retirePullRequest.ts', runner: 'runRetirePullRequestCli' },
    'branch:prune': { path: 'scripts/pruneRemoteBranches.ts', runner: 'runPruneRemoteBranchesCli' },
    'release:cut': { path: 'scripts/cutRelease.ts', runner: 'runCutReleaseCli' },
};

export function trustedDependencyPaths(command: TrustedGithubWriteCommand): readonly string[] {
    return trustedDependencyGraphs[command];
}

export function assertTrustedSourceGraph(
    command: TrustedGithubWriteCommand,
    sources: ReadonlyMap<string, string>
): void {
    const paths = trustedDependencyPaths(command);
    const pathSet = new Set(paths);
    for (const path of paths) {
        if (!sources.has(path)) {
            throw new Error(`trusted snapshot is missing ${path}`);
        }
    }
    for (const [path, source] of sources) {
        if (!pathSet.has(path)) {
            throw new Error(`trusted snapshot contains unexpected source ${path}`);
        }
        assertSnapshotResolvableImports(path, source, pathSet);
    }
}

/**
 * A bare specifier is the one import shape the snapshot cannot satisfy. It holds nothing but
 * `scripts/`, so Node resolves `node_modules` upward from a temporary directory, finds none, and the
 * command dies mid-delivery with `ERR_MODULE_NOT_FOUND` instead of refusing anything. Only `node:`
 * builtins and the pinned siblings are reachable there, and checking local specifiers alone left
 * that failure invisible until it happened.
 *
 * The loader carries exactly one exemption, named below, and every other source carries none. The
 * loader is the one file the launcher also runs from the protected primary checkout, where the
 * repository's packages do resolve, and it is the one source the snapshot writes and never imports —
 * which the second rule keeps true — so its `yaml` dependency never resolves from a snapshot at all.
 * What holds that parser behind a dynamic call is not this check but the reason it is written that
 * way: a static bare dependency would load for every non-delivery command too, though none reads a
 * workflow or may fail over a package it never uses. The spec pins that shape separately.
 */
function assertSnapshotResolvableImports(path: string, source: string, pathSet: ReadonlySet<string>): void {
    for (const dependency of localModuleDependencies(path, source)) {
        if (!pathSet.has(dependency)) {
            throw new Error(`${path} imports unchecked local dependency ${dependency}`);
        }
        if (dependency === BOOTSTRAP_PATH) {
            throw new Error(`${path} imports ${BOOTSTRAP_PATH}, which the trusted snapshot never executes`);
        }
    }
    for (const specifier of bareModuleSpecifiers(source)) {
        if (path === BOOTSTRAP_PATH && specifier === LOADER_EXEMPT_SPECIFIER) {
            continue;
        }
        throw new Error(`${path} imports ${specifier}, which does not resolve in the trusted snapshot`);
    }
}

/** The whole of the loader's exemption: this one package, in this one file, and nothing else. */
const LOADER_EXEMPT_SPECIFIER = 'yaml';

/**
 * Every static shape that names a module: a `from '...'` clause, a side-effect `import '...'`
 * statement, dynamic `import(...)` (including static template literals and parenthesized
 * specifiers), `import.meta.resolve(...)`, `require(...)` / `require.resolve(...)`, and chained
 * `createRequire(...)('...')`. Both rules below read these shapes, because a list that saw only
 * `from` accepted the others — and the dynamic call is the shape this loader itself uses, so the
 * bare-specifier rule passed vacuously on the very file it was written to hold.
 *
 * Specifiers are collected by walking syntax, not by regex over raw source. Comments and the contents
 * of string and template literals cannot contribute; only real import/require forms at code depth can.
 * Computed dynamic specifiers are enforced separately by `scripts/checkTrustedSnapshotClosure.ts`.
 */
export function snapshotImportSpecifiers(source: string): string[] {
    const specifiers = new Set<string>();
    scanImportSpecifiers(source, 0, source.length, specifiers, false);
    return [...specifiers];
}

const REGEX_PREFIX_KEYWORDS = new Set([
    'return',
    'case',
    'default',
    'else',
    'of',
    'in',
    'throw',
    'yield',
    'await',
    'typeof',
    'void',
    'delete',
    'new',
    'do',
]);

const CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

const REGEX_PREFIX_PUNCTUATION = new Set([
    '(',
    '[',
    '{',
    ',',
    ';',
    ':',
    '=',
    '!',
    '?',
    '&',
    '|',
    '^',
    '~',
    '+',
    '-',
    '*',
    '/',
    '%',
    '<',
    '>',
]);

function scanImportSpecifiers(
    source: string,
    start: number,
    end: number,
    specifiers: Set<string>,
    stopAtDepthZero: boolean
): number {
    let index = start;
    let depth = stopAtDepthZero ? 1 : null;
    let canStartRegex = true;
    let pendingControlHeader = false;
    const parenIsControlHeader: boolean[] = [];

    while (index < end) {
        const commentEnd = skipComment(source, index);
        if (commentEnd !== undefined) {
            index = commentEnd;
            continue;
        }
        const ch = source[index];
        if (ch === undefined || /\s/u.test(ch)) {
            index += 1;
            continue;
        }
        if (ch === "'" || ch === '"') {
            index = skipQuoted(source, index, ch);
            canStartRegex = false;
            pendingControlHeader = false;
            continue;
        }
        if (ch === '`') {
            index = scanTemplateLiteral(source, index, end, specifiers);
            canStartRegex = false;
            pendingControlHeader = false;
            continue;
        }
        if (ch === '/' && canStartRegex) {
            index = skipRegexLiteral(source, index, end);
            canStartRegex = false;
            pendingControlHeader = false;
            continue;
        }
        if (depth !== null) {
            if (ch === '{') {
                depth += 1;
                canStartRegex = true;
                pendingControlHeader = false;
                index += 1;
                continue;
            }
            if (ch === '}') {
                depth -= 1;
                if (depth === 0) {
                    return index + 1;
                }
                canStartRegex = false;
                pendingControlHeader = false;
                index += 1;
                continue;
            }
        }
        if (ch === '(') {
            parenIsControlHeader.push(pendingControlHeader);
            pendingControlHeader = false;
            canStartRegex = true;
            index += 1;
            continue;
        }
        if (ch === ')') {
            canStartRegex = parenIsControlHeader.pop() ?? false;
            pendingControlHeader = false;
            index += 1;
            continue;
        }
        if (ch === '=' && source[index + 1] === '>') {
            canStartRegex = true;
            pendingControlHeader = false;
            index += 2;
            continue;
        }
        if (isIdentStart(ch) && !isPrecededByIdentOrMember(source, index)) {
            const wordEnd = readIdentEnd(source, index);
            const word = source.slice(index, wordEnd);
            if (word === 'from') {
                const literal = readQuotedAt(source, skipWsAndComments(source, wordEnd));
                if (literal !== undefined) {
                    specifiers.add(literal.value);
                    index = literal.end;
                    canStartRegex = false;
                    pendingControlHeader = false;
                    continue;
                }
            } else if (word === 'import') {
                const parsed = readImportForm(source, wordEnd);
                if (parsed !== undefined) {
                    specifiers.add(parsed.value);
                    index = parsed.end;
                    canStartRegex = false;
                    pendingControlHeader = false;
                    continue;
                }
            } else if (word === 'require') {
                const parsed = readRequireForm(source, wordEnd);
                if (parsed !== undefined) {
                    specifiers.add(parsed.value);
                    index = parsed.end;
                    canStartRegex = false;
                    pendingControlHeader = false;
                    continue;
                }
            } else if (word === 'createRequire') {
                const parsed = readCreateRequireForm(source, wordEnd);
                if (parsed !== undefined) {
                    specifiers.add(parsed.value);
                    index = parsed.end;
                    canStartRegex = false;
                    pendingControlHeader = false;
                    continue;
                }
            }
            if (CONTROL_HEADER_KEYWORDS.has(word)) {
                pendingControlHeader = true;
                canStartRegex = false;
            } else if (word === 'await' && pendingControlHeader) {
                canStartRegex = true;
            } else {
                pendingControlHeader = false;
                canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
            }
            index = wordEnd;
            continue;
        }
        if (isIdentStart(ch)) {
            index = readIdentEnd(source, index);
            canStartRegex = false;
            pendingControlHeader = false;
            continue;
        }
        if (ch >= '0' && ch <= '9') {
            while (index < end && /[0-9A-Za-z_.$]/u.test(source[index] ?? '')) {
                index += 1;
            }
            canStartRegex = false;
            pendingControlHeader = false;
            continue;
        }
        canStartRegex = REGEX_PREFIX_PUNCTUATION.has(ch);
        pendingControlHeader = false;
        index += 1;
    }
    return index;
}

function skipRegexLiteral(source: string, start: number, end: number): number {
    let cursor = start + 1;
    let inCharClass = false;
    while (cursor < end) {
        const ch = source[cursor];
        if (ch === '\\') {
            cursor += 2;
            continue;
        }
        if (ch === '[') {
            inCharClass = true;
            cursor += 1;
            continue;
        }
        if (ch === ']') {
            inCharClass = false;
            cursor += 1;
            continue;
        }
        if (ch === '/' && !inCharClass) {
            cursor += 1;
            while (cursor < end && /[a-z]/iu.test(source[cursor] ?? '')) {
                cursor += 1;
            }
            return cursor;
        }
        if (ch === '\n' || ch === '\r') {
            return cursor;
        }
        cursor += 1;
    }
    return end;
}

function scanTemplateLiteral(source: string, index: number, end: number, specifiers: Set<string>): number {
    let cursor = index + 1;
    while (cursor < end) {
        const ch = source[cursor];
        if (ch === '\\') {
            cursor += 2;
            continue;
        }
        if (ch === '`') {
            return cursor + 1;
        }
        if (ch === '$' && source[cursor + 1] === '{') {
            cursor = scanImportSpecifiers(source, cursor + 2, end, specifiers, true);
            continue;
        }
        cursor += 1;
    }
    return end;
}

function readImportForm(source: string, afterImport: number): { value: string; end: number } | undefined {
    const next = skipWsAndComments(source, afterImport);
    if (source[next] === "'" || source[next] === '"') {
        return readQuotedAt(source, next);
    }
    if (source[next] === '(') {
        return readStaticCallArg(source, next);
    }
    const dot = skipOptionalDot(source, next);
    if (dot !== undefined) {
        const afterDot = skipWsAndComments(source, dot);
        if (matchWord(source, afterDot, 'meta')) {
            const metaDot = skipOptionalDot(source, skipWsAndComments(source, afterDot + 4));
            if (metaDot !== undefined) {
                const afterMetaDot = skipWsAndComments(source, metaDot);
                if (matchWord(source, afterMetaDot, 'resolve')) {
                    const callOpen = skipOptionalCall(source, skipWsAndComments(source, afterMetaDot + 7));
                    if (callOpen !== undefined) {
                        return readStaticCallArg(source, callOpen);
                    }
                }
            }
        }
    }
    return undefined;
}

function readRequireForm(source: string, afterRequire: number): { value: string; end: number } | undefined {
    const next = skipWsAndComments(source, afterRequire);
    const directCall = skipOptionalCall(source, next);
    if (directCall !== undefined) {
        return readStaticCallArg(source, directCall);
    }
    const dot = skipOptionalDot(source, next);
    if (dot !== undefined) {
        const afterDot = skipWsAndComments(source, dot);
        if (matchWord(source, afterDot, 'resolve')) {
            const callOpen = skipOptionalCall(source, skipWsAndComments(source, afterDot + 7));
            if (callOpen !== undefined) {
                return readStaticCallArg(source, callOpen);
            }
        }
    }
    return undefined;
}

function skipOptionalDot(source: string, index: number): number | undefined {
    if (source[index] === '.' && source[index + 1] !== '.') {
        return index + 1;
    }
    if (source[index] === '?' && source[index + 1] === '.' && source[index + 2] !== '.') {
        return index + 2;
    }
    return undefined;
}

function skipOptionalCall(source: string, index: number): number | undefined {
    if (source[index] === '(') {
        return index;
    }
    if (source[index] === '?' && source[index + 1] === '.' && source[index + 2] === '(') {
        return index + 2;
    }
    return undefined;
}

function readCreateRequireForm(source: string, afterName: number): { value: string; end: number } | undefined {
    const open = skipWsAndComments(source, afterName);
    if (source[open] !== '(') {
        return undefined;
    }
    const afterFirstCall = skipBalancedParens(source, open);
    if (afterFirstCall === undefined) {
        return undefined;
    }
    return readRequireForm(source, afterFirstCall);
}

function readStaticCallArg(source: string, openParen: number): { value: string; end: number } | undefined {
    let cursor = skipWsAndComments(source, openParen + 1);
    let innerParens = 0;
    while (source[cursor] === '(') {
        innerParens += 1;
        cursor = skipWsAndComments(source, cursor + 1);
    }
    const literal = source[cursor] === '`' ? readStaticTemplateAt(source, cursor) : readQuotedAt(source, cursor);
    if (literal === undefined) {
        return undefined;
    }
    let after = skipWsAndComments(source, literal.end);
    while (innerParens > 0 && source[after] === ')') {
        innerParens -= 1;
        after = skipWsAndComments(source, after + 1);
    }
    if (
        source[after] === ')' ||
        source[after] === ',' ||
        matchWord(source, after, 'as') ||
        matchWord(source, after, 'satisfies')
    ) {
        return { value: literal.value, end: after };
    }
    return undefined;
}

function skipBalancedParens(source: string, openParen: number): number | undefined {
    return skipDelimited(source, openParen + 1, source.length, '(', ')');
}

function skipTemplateLiteral(source: string, start: number, end: number): number {
    let cursor = start + 1;
    while (cursor < end) {
        const ch = source[cursor];
        if (ch === '\\') {
            cursor += 2;
            continue;
        }
        if (ch === '`') {
            return cursor + 1;
        }
        if (ch === '$' && source[cursor + 1] === '{') {
            cursor = skipDelimited(source, cursor + 2, end, '{', '}') ?? end;
            continue;
        }
        cursor += 1;
    }
    return end;
}

function skipDelimited(
    source: string,
    start: number,
    end: number,
    openChar: '(' | '{',
    closeChar: ')' | '}'
): number | undefined {
    let cursor = start;
    let depth = 1;
    let canStartRegex = true;
    let pendingControlHeader = false;
    const parenIsControlHeader: boolean[] = [];

    while (cursor < end) {
        const commentEnd = skipComment(source, cursor);
        if (commentEnd !== undefined) {
            cursor = commentEnd;
            continue;
        }
        const ch = source[cursor];
        if (ch === undefined || /\s/u.test(ch)) {
            cursor += 1;
            continue;
        }
        if (ch === "'" || ch === '"') {
            cursor = skipQuoted(source, cursor, ch);
            canStartRegex = false;
            pendingControlHeader = false;
            continue;
        }
        if (ch === '`') {
            cursor = skipTemplateLiteral(source, cursor, end);
            canStartRegex = false;
            pendingControlHeader = false;
            continue;
        }
        if (ch === '/' && canStartRegex) {
            cursor = skipRegexLiteral(source, cursor, end);
            canStartRegex = false;
            pendingControlHeader = false;
            continue;
        }
        if (ch === openChar) {
            depth += 1;
            if (ch === '(') {
                parenIsControlHeader.push(pendingControlHeader);
            }
            pendingControlHeader = false;
            canStartRegex = true;
            cursor += 1;
            continue;
        }
        if (ch === closeChar) {
            depth -= 1;
            if (depth === 0) {
                return cursor + 1;
            }
            canStartRegex = ch === ')' ? (parenIsControlHeader.pop() ?? false) : false;
            pendingControlHeader = false;
            cursor += 1;
            continue;
        }
        if (ch === '(') {
            parenIsControlHeader.push(pendingControlHeader);
            pendingControlHeader = false;
            canStartRegex = true;
            cursor += 1;
            continue;
        }
        if (ch === ')') {
            canStartRegex = parenIsControlHeader.pop() ?? false;
            pendingControlHeader = false;
            cursor += 1;
            continue;
        }
        if (ch === '=' && source[cursor + 1] === '>') {
            canStartRegex = true;
            pendingControlHeader = false;
            cursor += 2;
            continue;
        }
        if (isIdentStart(ch)) {
            const wordEnd = readIdentEnd(source, cursor);
            if (isPrecededByIdentOrMember(source, cursor)) {
                canStartRegex = false;
                pendingControlHeader = false;
            } else {
                const word = source.slice(cursor, wordEnd);
                if (CONTROL_HEADER_KEYWORDS.has(word)) {
                    pendingControlHeader = true;
                    canStartRegex = false;
                } else if (word === 'await' && pendingControlHeader) {
                    canStartRegex = true;
                } else {
                    pendingControlHeader = false;
                    canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
                }
            }
            cursor = wordEnd;
            continue;
        }
        canStartRegex = REGEX_PREFIX_PUNCTUATION.has(ch);
        pendingControlHeader = false;
        cursor += 1;
    }
    return undefined;
}

function skipComment(source: string, index: number): number | undefined {
    if (source[index] !== '/') {
        return undefined;
    }
    if (source[index + 1] === '/') {
        let cursor = index + 2;
        while (
            cursor < source.length &&
            source[cursor] !== '\n' &&
            source[cursor] !== '\r' &&
            source[cursor] !== '\u2028' &&
            source[cursor] !== '\u2029'
        ) {
            cursor += 1;
        }
        return cursor;
    }
    if (source[index + 1] === '*') {
        const close = source.indexOf('*/', index + 2);
        return close === -1 ? source.length : close + 2;
    }
    return undefined;
}

function skipQuoted(source: string, index: number, quote: string): number {
    let cursor = index + 1;
    while (cursor < source.length) {
        const ch = source[cursor];
        if (ch === '\\') {
            cursor += 2;
            continue;
        }
        if (ch === quote) {
            return cursor + 1;
        }
        if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') {
            return cursor;
        }
        cursor += 1;
    }
    return source.length;
}

function readQuotedAt(source: string, index: number): { value: string; end: number } | undefined {
    const quote = source[index];
    if (quote !== "'" && quote !== '"') {
        return undefined;
    }
    let cursor = index + 1;
    let value = '';
    while (cursor < source.length) {
        const ch = source[cursor];
        if (ch === '\\') {
            if (cursor + 1 >= source.length) {
                return undefined;
            }
            value += source[cursor + 1];
            cursor += 2;
            continue;
        }
        if (ch === quote) {
            return { value, end: cursor + 1 };
        }
        if (ch === '\n' || ch === '\r') {
            return undefined;
        }
        value += ch;
        cursor += 1;
    }
    return undefined;
}

function readStaticTemplateAt(source: string, index: number): { value: string; end: number } | undefined {
    if (source[index] !== '`') {
        return undefined;
    }
    let cursor = index + 1;
    let value = '';
    while (cursor < source.length) {
        const ch = source[cursor];
        if (ch === '\\') {
            if (cursor + 1 >= source.length) {
                return undefined;
            }
            value += source[cursor + 1];
            cursor += 2;
            continue;
        }
        if (ch === '`') {
            return { value, end: cursor + 1 };
        }
        if (ch === '$' && source[cursor + 1] === '{') {
            return undefined;
        }
        value += ch;
        cursor += 1;
    }
    return undefined;
}

function skipWsAndComments(source: string, index: number): number {
    let cursor = index;
    while (cursor < source.length) {
        const commentEnd = skipComment(source, cursor);
        if (commentEnd !== undefined) {
            cursor = commentEnd;
            continue;
        }
        if (/\s/u.test(source[cursor] ?? '')) {
            cursor += 1;
            continue;
        }
        break;
    }
    return cursor;
}

function isIdentStart(ch: string | undefined): boolean {
    return ch !== undefined && /[A-Za-z_$]/u.test(ch);
}

function isIdentContinue(ch: string | undefined): boolean {
    return ch !== undefined && /[A-Za-z0-9_$]/u.test(ch);
}

function readIdentEnd(source: string, start: number): number {
    let cursor = start + 1;
    while (cursor < source.length && isIdentContinue(source[cursor])) {
        cursor += 1;
    }
    return cursor;
}

function matchWord(source: string, index: number, word: string): boolean {
    return source.startsWith(word, index) && !isIdentContinue(source[index + word.length]);
}

function isPrecededByIdentOrMember(source: string, index: number): boolean {
    if (index > 0 && isIdentContinue(source[index - 1])) {
        return true;
    }
    let cursor = index - 1;
    while (cursor >= 0 && (source[cursor] === ' ' || source[cursor] === '\t')) {
        cursor -= 1;
    }
    if (cursor < 0) {
        return false;
    }
    if (source[cursor] === '#') {
        return true;
    }
    if (source[cursor] === '.') {
        return !(source[cursor - 1] === '.' && source[cursor - 2] === '.');
    }
    return false;
}

export function bareModuleSpecifiers(source: string): string[] {
    return snapshotImportSpecifiers(source).filter(
        (specifier) => !specifier.startsWith('.') && !specifier.startsWith('node:')
    );
}

export function localModuleDependencies(path: string, source: string): string[] {
    const dependencies = snapshotImportSpecifiers(source)
        .filter((specifier) => specifier.startsWith('.'))
        .map((specifier) => posix.normalize(posix.join(posix.dirname(path), specifier)));
    return [...new Set(dependencies)];
}

export async function runTrustedGithubWriteCommand(
    command: TrustedGithubWriteCommand,
    args: string[],
    port: TrustedSourcePort
): Promise<number> {
    const commit = port.resolveOriginMain();
    return runTrustedGithubWriteCommandAtCommit(command, args, port, commit);
}

async function runTrustedGithubWriteCommandAtCommit(
    command: TrustedGithubWriteCommand,
    args: string[],
    port: TrustedSourcePort,
    commit: string
): Promise<number> {
    if (commit.trim() === '') {
        throw new Error('origin/main did not resolve to a commit');
    }
    // Every script the command *executes* is read from `origin/main` and run
    // from the snapshot below, so whatever a lane holds for those — mutated, or
    // merely older than main — cannot reach the GitHub write. Refusing on a
    // difference protected none of them any further, and it forced a lane that
    // had only fallen behind to merge main first. A merge can resolve cleanly
    // and leave generated artifacts stale, so that requirement cost real safety
    // to buy none.
    //
    // The package route is accepted only from the protected primary checkout,
    // where this loader is compared with the pinned origin commit before the
    // closure runs. A lane path is command data; no lane package or helper is an
    // executable input to this process.
    const sources = new Map<string, string>();
    for (const path of trustedDependencyPaths(command)) {
        sources.set(path, port.readOriginSource(commit, path));
    }
    assertTrustedSourceGraph(command, sources);
    const gateWorkflow = command === 'deliver' ? await readGateWorkflow(port, commit) : undefined;
    return port.executeSnapshot(command, args, { commit, sources, gateWorkflow });
}

function errorDetail(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * The one dependency this loader takes beyond Node's builtins, and deliberately so: `yaml` is the
 * parser the GitHub-adjacent tooling in this repository already uses, and the launcher runs from the
 * protected primary checkout where it resolves.
 *
 * It is imported here rather than at the top of the file for two reasons. Only `deliver` needs a
 * workflow, so every other command must not fail to start over a package it never reads. And a
 * failure to resolve it arrives as a rejected promise the caller turns into a
 * refusal, where a static import would instead kill the process with `ERR_MODULE_NOT_FOUND` — the
 * merge gate must refuse when it cannot parse the workflow, never crash past the question.
 */
async function parseYaml(source: string): Promise<unknown> {
    const { parse } = await import('yaml');
    return parse(source);
}

/**
 * Only `deliver` reads a workflow, and it reads it at the same pinned commit its own code came from
 * — never the working tree, never a local `HEAD`, either of which would let one unpulled or
 * uncommitted edit reshape the merge gate.
 *
 * An unreadable workflow is carried across as a reason rather than thrown here, so the refusal is
 * worded and owned by the gate. Nothing is resolved or filtered on the way: whatever the workflow
 * declares for a job arrives as it was written.
 */
async function readGateWorkflow(port: TrustedSourcePort, commit: string): Promise<TrustedGateWorkflow> {
    let source: string;
    try {
        source = port.readOriginSource(commit, HEALTH_GATES_WORKFLOW_PATH);
    } catch (error) {
        return { unreadable: `it cannot be read at ${commit}: ${errorDetail(error)}` };
    }
    return summarizeGateWorkflow(source, (usesPath) => port.readOriginSource(commit, usesPath));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The parse the gate cannot perform for itself. A real YAML parser is the point: a line-oriented
 * reader diverges from it on continuation, key spelling, comment separators, block scalars, anchors,
 * aliases, tags and field indentation, and each divergence silently yields a check name GitHub never
 * reports — which matches nothing, and tolerates the cancellation it was meant to catch.
 */
export async function summarizeGateWorkflow(
    source: string,
    readCalled?: (usesPath: string) => string
): Promise<TrustedGateWorkflow> {
    let workflow: unknown;
    try {
        workflow = await parseYaml(source);
    } catch (error) {
        return { unreadable: `it is not valid YAML: ${errorDetail(error)}` };
    }
    const jobs = isRecord(workflow) ? workflow.jobs : undefined;
    if (!isRecord(jobs)) {
        return { unreadable: 'it declares no jobs mapping' };
    }
    const summary = summarizeJobs(jobs);
    const called: Record<string, TrustedCalledWorkflow> = Object.create(null) as Record<string, TrustedCalledWorkflow>;
    if (readCalled !== undefined) {
        for (const job of Object.values(summary)) {
            // Only a local call can be read at the pinned commit. Anything else stays uncarried, and
            // deriving what that means stays the gate's rule exactly as an unreadable file does.
            if (typeof job.uses !== 'string' || !job.uses.startsWith('./') || job.uses in called) {
                continue;
            }
            called[job.uses] = await summarizeCalledWorkflow(job.uses, readCalled);
        }
    }
    return { jobs: summary, called };
}

/**
 * A called workflow crosses with the same fidelity as the caller: nothing resolved, nothing
 * filtered. A file that cannot be read or parsed crosses as the reason, so the refusal is worded
 * and owned by the gate rather than thrown here.
 */
async function summarizeCalledWorkflow(
    usesPath: string,
    readCalled: (usesPath: string) => string
): Promise<TrustedCalledWorkflow> {
    let source: string;
    try {
        source = readCalled(usesPath);
    } catch (error) {
        return { unreadable: `it cannot be read at the pinned commit: ${errorDetail(error)}` };
    }
    let workflow: unknown;
    try {
        workflow = await parseYaml(source);
    } catch (error) {
        return { unreadable: `it is not valid YAML: ${errorDetail(error)}` };
    }
    if (!isRecord(workflow) || !isRecord(workflow.jobs)) {
        return { unreadable: 'it declares no jobs mapping' };
    }
    return { name: carriedName(workflow.name), jobs: summarizeJobs(workflow.jobs) };
}

function summarizeJobs(jobs: Record<string, unknown>): Record<string, TrustedWorkflowJob> {
    // A job id is workflow-controlled text, and GitHub accepts `__proto__` as one. Assigning that
    // key on an object literal moves the prototype instead of creating an own property, and
    // `JSON.stringify` then drops the job from the summary entirely — so the gate never sees a job
    // the workflow declares. A prototype-free map has no such key to hit.
    const summary: Record<string, TrustedWorkflowJob> = Object.create(null) as Record<string, TrustedWorkflowJob>;
    for (const [jobId, job] of Object.entries(jobs)) {
        summary[jobId] = isRecord(job)
            ? { name: carriedName(job.name), needs: job.needs, uses: job.uses, strategy: job.strategy }
            : {};
    }
    return summary;
}

/** What a name that is not text crosses as, chosen so no `JSON.stringify` can turn it back into text. */
const NON_TEXT_NAME = { notText: true };

/**
 * The summary crosses to the gate as JSON, which carries less than YAML produces: `Infinity` and
 * `NaN` — what `.inf` and `.nan` parse to — are written as `null`, and a timestamp is written as a
 * quoted string. Either way the gate stops seeing a name that is not text: `null` reads as "declares
 * no name" and answers with the job id, and a quoted timestamp reads as a name GitHub never reports.
 * Both erase the refusal such a declaration is owed, so anything but a string crosses as a value
 * that is not text on either side of the boundary. Deciding what that means stays the gate's rule.
 */
function carriedName(name: unknown): unknown {
    if (name === undefined || name === null || typeof name === 'string') {
        return name;
    }
    return NON_TEXT_NAME;
}

/**
 * The snapshot's own module-type boundary (#5466). The copied closure is ES module source, as the
 * repository's `"type": "module"` declares, but it lands under the temp directory, whose nearest
 * package.json is whatever encloses it — the guard's typeless `{}` boundary in an agent session —
 * so Node would reparse every module and warn on stderr. Only the type crosses; nothing else of the
 * repository manifest does.
 */
export const TRUSTED_SNAPSHOT_PACKAGE_JSON = '{ "type": "module" }\n';

export async function executeTrustedSnapshot(
    command: TrustedGithubWriteCommand,
    args: string[],
    snapshot: TrustedSourceSnapshot,
    runSnapshot: SnapshotRunner = runSnapshotModule
): Promise<number> {
    const snapshotRoot = mkdtempSync(join(tmpdir(), 'sourdaw-trusted-write-'));
    try {
        writeFileSync(join(snapshotRoot, 'package.json'), TRUSTED_SNAPSHOT_PACKAGE_JSON, {
            encoding: 'utf8',
            flag: 'wx',
            mode: 0o600,
        });
        for (const [path, source] of snapshot.sources) {
            if (!path.startsWith('scripts/') || posix.normalize(path) !== path || path.includes('..')) {
                throw new Error(`invalid trusted snapshot path ${path}`);
            }
            const target = resolve(snapshotRoot, path);
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, source, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        }
        const entry = commandEntries[command];
        const result = await runSnapshot(resolve(snapshotRoot, entry.path), entry.runner, args, snapshot, command);
        if (!Number.isSafeInteger(result)) {
            throw new TypeError(`trusted ${command} snapshot returned an invalid exit code`);
        }
        return result;
    } finally {
        rmSync(snapshotRoot, { recursive: true, force: true });
    }
}

async function runSnapshotModule(
    entryPath: string,
    runner: string,
    args: string[],
    snapshot: TrustedSourceSnapshot,
    command: TrustedGithubWriteCommand
): Promise<number> {
    const source = [
        "import { pathToFileURL } from 'node:url';",
        'const [entryPath, runner, ...args] = process.argv.slice(2);',
        'const loaded = await import(pathToFileURL(entryPath).href);',
        'const command = Reflect.get(loaded, runner);',
        "if (typeof command !== 'function') throw new Error(`trusted snapshot does not export ${runner}`);",
        'const trustedLauncher = typeof process.env.SOURDAW_TRUSTED_PRIMARY_ROOT === "string" && typeof process.env.SOURDAW_TRUSTED_GIT_PATH === "string" && typeof process.env.SOURDAW_TRUSTED_GH_PATH === "string" ? { primaryRoot: process.env.SOURDAW_TRUSTED_PRIMARY_ROOT, gitPath: process.env.SOURDAW_TRUSTED_GIT_PATH, ghPath: process.env.SOURDAW_TRUSTED_GH_PATH, ...(typeof process.env.SOURDAW_TRUSTED_PS_PATH === "string" ? { psPath: process.env.SOURDAW_TRUSTED_PS_PATH } : {}), ...(typeof process.env.SOURDAW_TRUSTED_POWERSHELL_PATH === "string" ? { powershellPath: process.env.SOURDAW_TRUSTED_POWERSHELL_PATH } : {}) } : undefined;',
        'const dependencies = runner === "runDeliverCli" ? { trustedLauncher } : undefined;',
        'const result = dependencies === undefined ? await command(args) : await command(args, dependencies);',
        "if (!Number.isSafeInteger(result)) throw new Error('trusted snapshot returned an invalid exit code');",
        'process.exitCode = result;',
    ].join('\n');
    const detached = trustedSnapshotRunsDetached(command);
    const child = spawn(
        process.execPath,
        ['--input-type=module', '--eval', source, 'trusted-snapshot-runner', entryPath, runner, ...args],
        {
            cwd: process.cwd(),
            env: trustedSnapshotEnv(snapshot),
            stdio: 'inherit',
            shell: false,
            detached,
        }
    );
    if (child.pid === undefined) {
        throw new Error('trusted snapshot launcher could not determine the child process');
    }
    const restoreSignalHandlers = detached ? forwardSnapshotSignals(child.pid, process.platform) : () => undefined;
    try {
        const result = await new Promise<{ status: number | null; signal: NodeJS.Signals | null }>(
            (resolve, reject) => {
                child.once('error', reject);
                child.once('close', (status, signal) => resolve({ status, signal }));
            }
        );
        if (result.status === null) {
            throw new Error(`trusted snapshot terminated by ${result.signal ?? 'unknown signal'}`);
        }
        if (result.status !== 0) {
            throw new Error(`trusted snapshot failed with exit ${result.status}`);
        }
        return result.status;
    } finally {
        restoreSignalHandlers();
    }
}

function forwardSnapshotSignals(pid: number, platform: NodeJS.Platform): () => void {
    const forward = (signal: NodeJS.Signals) => forwardTrustedSnapshotSignal(pid, true, platform, signal);
    const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const signal of signals) {
        process.on(signal, forward);
    }
    return () => {
        for (const signal of signals) {
            process.off(signal, forward);
        }
    };
}

export function trustedSnapshotEnv(
    snapshot: TrustedSourceSnapshot,
    parent: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
    const env = trustedGitReadEnv(parent);
    if (snapshot.gateWorkflow !== undefined) {
        env[TRUSTED_GATE_WORKFLOW_ENV] = JSON.stringify(snapshot.gateWorkflow);
    }
    const launcher = snapshot.launcher;
    if (launcher === undefined) {
        return env;
    }
    const pathEntries = [dirname(launcher.gitPath), dirname(launcher.ghPath)];
    for (const tool of [launcher.psPath, launcher.powershellPath, launcher.pnpmPath]) {
        if (tool !== undefined) {
            pathEntries.push(dirname(tool));
        }
    }
    pathEntries.push(dirname(process.execPath));
    env.PATH = [...new Set(pathEntries)].join(delimiter);
    env[TRUSTED_PRIMARY_ROOT_ENV] = launcher.primaryRoot;
    env[TRUSTED_COMMON_DIR_ENV] = launcher.commonDir;
    env[TRUSTED_GIT_PATH_ENV] = launcher.gitPath;
    env[TRUSTED_GH_PATH_ENV] = launcher.ghPath;
    if (launcher.psPath !== undefined) {
        env[TRUSTED_PS_PATH_ENV] = launcher.psPath;
    }
    if (launcher.powershellPath !== undefined) {
        env[TRUSTED_POWERSHELL_PATH_ENV] = launcher.powershellPath;
    }
    env[TRUSTED_ORIGIN_COMMIT_ENV] = snapshot.commit;
    return env;
}

function captureGit(repositoryRoot: string, gitPath: string, args: string[]): string {
    const result = spawnSync(gitPath, args, {
        cwd: repositoryRoot,
        env: trustedGitReadEnv(),
        encoding: 'utf8',
        shell: false,
    });
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(result.stderr.trim() || `git failed with exit ${result.status ?? 'signal'}`);
    }
    return result.stdout;
}

// This loader must remain self-contained until it has pinned and validated the source closure, so
// the Git-read environment intentionally duplicates the identity helper's policy instead of
// importing lane-local code before trust is established.
export function trustedGitReadEnv(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...parent };
    for (const key of Object.keys(env)) {
        const normalizedKey = key.toUpperCase();
        if (
            normalizedKey.startsWith('GIT_') ||
            normalizedKey.startsWith('GH_') ||
            normalizedKey.startsWith('GITHUB_') ||
            normalizedKey.startsWith('SOURDAW_GITHUB_APP_') ||
            normalizedKey.startsWith('SOURDAW_TRUSTED_') ||
            normalizedKey.startsWith('NODE_') ||
            normalizedKey === 'SSH_AUTH_SOCK'
        ) {
            delete env[key];
        }
    }
    env.GIT_CONFIG_GLOBAL = '/dev/null';
    env.GIT_CONFIG_SYSTEM = '/dev/null';
    env.GIT_NO_REPLACE_OBJECTS = '1';
    env.GIT_TERMINAL_PROMPT = '0';
    env.GIT_SSH_COMMAND = '/usr/bin/false';
    env.GIT_SSH = '/usr/bin/false';
    env.GCM_INTERACTIVE = 'never';
    return env;
}

export function resolveTrustedExecutable(
    name: 'git' | 'gh' | 'ps',
    parent: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform
): string {
    const found = firstExecutableOnPath(name, parent, platform);
    if (found === undefined) {
        throw new Error(`cannot resolve trusted ${name} executable from the launcher PATH`);
    }
    return found;
}

/**
 * The first executable named `name` in an absolute PATH directory. An empty or relative entry names
 * the working directory, which a lane can populate, so it is skipped rather than resolved. The
 * protected launcher freezes the executable it finds before any lane-selected child starts.
 */
function firstExecutableOnPath(
    name: string,
    parent: NodeJS.ProcessEnv,
    platform: NodeJS.Platform,
    suffix = platform === 'win32' ? '.exe' : ''
): string | undefined {
    for (const directory of (parent.PATH ?? '').split(platform === 'win32' ? ';' : delimiter)) {
        if (!isAbsolute(directory)) {
            continue;
        }
        const candidate = resolve(directory, `${name}${suffix}`);
        try {
            accessSync(candidate, constants.X_OK);
            return realpathSync(candidate);
        } catch {
            // Try the next operator-provided PATH entry.
        }
    }
    return undefined;
}

export function resolveTrustedPowerShellExecutable(
    parent: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform
): string {
    const found = firstExecutableOnPath('powershell', parent, platform);
    if (found === undefined) {
        throw new Error('cannot resolve trusted powershell executable from the launcher PATH');
    }
    return found;
}

function repositoryCommonDir(checkoutRoot: string, gitPath: string): string {
    const value = captureGit(checkoutRoot, gitPath, ['rev-parse', '--git-common-dir']).trim();
    return realpathSync(isAbsolute(value) ? value : resolve(checkoutRoot, value));
}

export function resolveTrustedLauncherBinding(
    launcherRoot: string,
    parent: NodeJS.ProcessEnv = process.env,
    command?: TrustedGithubWriteCommand,
    platform: NodeJS.Platform = process.platform
): TrustedLauncherBinding {
    const root = realpathSync(launcherRoot);
    const gitPath = resolveTrustedExecutable('git', parent, platform);
    const commonDir = repositoryCommonDir(root, gitPath);
    const primaryRoot = realpathSync(dirname(commonDir));
    if (root !== primaryRoot) {
        throw new Error('trusted GitHub writes must be launched from the protected primary checkout');
    }
    return {
        primaryRoot,
        commonDir,
        gitPath,
        ghPath: resolveTrustedExecutable('gh', parent, platform),
        psPath:
            platform !== 'win32' && commandFencesItsLockOwner(command)
                ? resolveTrustedExecutable('ps', parent, platform)
                : undefined,
        powershellPath:
            platform === 'win32' && commandFencesItsLockOwner(command)
                ? resolveTrustedPowerShellExecutable(parent, platform)
                : undefined,
        pnpmPath:
            firstExecutableOnPath('pnpm', parent, platform) ??
            (platform === 'win32' ? firstExecutableOnPath('pnpm', parent, platform, '.cmd') : undefined),
    };
}

/**
 * The commit every trusted write executes is the one GitHub reports for main, never a local ref. Both
 * `refs/remotes/origin/main` and the `origin` URL live in the shared repository any lane can write, so
 * resolving either would let a lane choose the code that runs beside an App key. The launcher asks
 * GitHub by explicit URL and pins the reported SHA; the fetch only brings that commit's objects. The
 * store skips objects it already holds and does not re-hash them on read, so a lane can plant forged
 * bytes under a real id; `verifiedObjectReader` hashes every object it reads for the pin and refuses
 * a mismatch.
 *
 * The shared repository's config is lane-writable too, and plain keys in it (`http.curloptResolve`,
 * `http.sslCAInfo`, `url.<base>.insteadOf`, hooks) steer a transport no denylist can enumerate. So the
 * network calls never run in that repository: they run in a fresh bare repository the launcher creates
 * and removes, whose config it writes itself, under the scrubbed read environment that ignores global
 * and system config. Its object directory is the primary's store, so the fetched objects land where
 * every later read finds them. Its one seed ref, the primary's tracking ref when that names a local
 * commit, is only a negotiation hint so the fetch need not download the whole history; it is never the
 * pin. Automatic gc and maintenance stay off because that repository's refs reach only main, so a gc
 * there would prune the primary's store. `core.askPass` stays empty because the scrubbed environment
 * still carries `SSH_ASKPASS`, and an anonymous read must refuse rather than prompt.
 *
 * Once the pinned commit is verified, the primary's tracking ref is set to it with hooks off, so
 * commands that read `origin/main` in the primary see the commit they execute.
 *
 * Every failure refuses. There is no offline mode: each trusted command writes to GitHub anyway, so a
 * run that cannot reach it has nothing to do, and running a stale or lane-chosen snapshot is exactly
 * what this pin exists to prevent (#4436 is the staleness half of the same failure).
 */
export type OriginFetchOutcome = { commit: string };

export type OriginFetchSpawn = (
    command: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv }
) => { status: number | null; stdout: string | undefined; stderr: string | undefined };

/** The public repository the launcher pins; it is read anonymously, so no credential is involved. */
export const GITHUB_ORIGIN_URL = 'https://github.com/jcosta33/sourdaw.git';

const PINNED_REF = 'refs/pinned/main';
const SEED_REF = 'refs/pinned/seed';

const PIN_REPOSITORY_CONFIG: readonly (readonly [string, string])[] = [
    ['gc.auto', '0'],
    ['maintenance.auto', 'false'],
    ['fetch.writeCommitGraph', 'false'],
    ['core.askPass', ''],
];

function refuseOriginPin(reason: string): never {
    throw new Error(
        `cannot pin origin/main from GitHub: ${reason}; refusing to run a trusted write from an unverified snapshot`
    );
}

function spawnDiagnostic(result: { status: number | null; stderr: string | undefined }, label: string): string {
    const detail = result.stderr?.trim();
    return detail === undefined || detail === ''
        ? `${label} failed without diagnostics (exit ${result.status ?? 'signal'})`
        : `${label} failed: ${detail}`;
}

function reportedMainCommit(stdout: string | undefined): string {
    const lines = (stdout ?? '').split('\n').filter((line) => line !== '');
    const match = lines.length === 1 ? /^([0-9a-f]{40})\trefs\/heads\/main$/u.exec(lines[0] ?? '') : null;
    if (match?.[1] === undefined) {
        refuseOriginPin('git ls-remote did not report exactly one refs/heads/main');
    }
    return match[1];
}

export function fetchOriginMain(
    input: { gitPath: string; primaryRoot: string; commonDir: string },
    spawn: OriginFetchSpawn = (command, args, options) => spawnSync(command, args, { ...options, encoding: 'utf8' })
): OriginFetchOutcome {
    const pinRepository = mkdtempSync(join(tmpdir(), 'sourdaw-origin-pin-'));
    try {
        const pinEnv: NodeJS.ProcessEnv = {
            ...trustedGitReadEnv(),
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_DIR: pinRepository,
            GIT_OBJECT_DIRECTORY: join(input.commonDir, 'objects'),
        };
        const pinGit = (args: string[]) => spawn(input.gitPath, args, { cwd: pinRepository, env: pinEnv });
        const primaryGit = (args: string[]) =>
            spawn(input.gitPath, args, { cwd: input.primaryRoot, env: trustedGitReadEnv() });
        const required = (args: string[], label: string) => {
            const result = pinGit(args);
            if (result.status !== 0) {
                refuseOriginPin(spawnDiagnostic(result, label));
            }
            return result;
        };

        required(['init', '--quiet', '--bare', '--template='], 'creating the pin repository');
        for (const [key, value] of PIN_REPOSITORY_CONFIG) {
            required(['config', key, value], 'configuring the pin repository');
        }
        seedNegotiationHint(primaryGit, pinGit);

        const commit = reportedMainCommit(
            required(['ls-remote', GITHUB_ORIGIN_URL, 'refs/heads/main'], 'git ls-remote').stdout
        );
        required(
            [
                'fetch',
                '--no-tags',
                '--no-auto-gc',
                '--no-write-fetch-head',
                GITHUB_ORIGIN_URL,
                `+refs/heads/main:${PINNED_REF}`,
            ],
            'git fetch'
        );
        required(['cat-file', '-e', `${commit}^{commit}`], `verifying ${commit}`);

        const tracked = primaryGit([
            '-c',
            'core.hooksPath=/dev/null',
            'update-ref',
            '--no-deref',
            'refs/remotes/origin/main',
            commit,
        ]);
        if (tracked.status !== 0) {
            refuseOriginPin(spawnDiagnostic(tracked, 'updating the tracking ref'));
        }
        return { commit };
    } finally {
        rmSync(pinRepository, { recursive: true, force: true });
    }
}

/**
 * Seeds the pin repository with the primary's tracking ref so the fetch negotiates from it. A ref that
 * does not resolve to a commit in the store is simply not offered; the hint can only shrink the
 * download, because the pin is the SHA GitHub reports and the fetch must still bring that commit.
 */
function seedNegotiationHint(
    primaryGit: (args: string[]) => ReturnType<OriginFetchSpawn>,
    pinGit: (args: string[]) => ReturnType<OriginFetchSpawn>
): void {
    const hint = primaryGit(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main^{commit}']);
    const seed = (hint.stdout ?? '').trim();
    if (hint.status !== 0 || !/^[0-9a-f]{40}$/u.test(seed)) {
        return;
    }
    if (pinGit(['cat-file', '-e', `${seed}^{commit}`]).status !== 0) {
        return;
    }
    pinGit(['update-ref', SEED_REF, seed]);
}

type GitObjectType = 'commit' | 'tree' | 'blob';

/**
 * Git does not re-hash a loose object when it reads one, and the fetch skips objects already in the
 * store, so a lane can plant forged bytes under a real object id in the shared `.git/objects`. Every
 * object the launcher reads for the pinned commit is therefore hashed here and refused unless it hashes
 * to the id it was read by, from the pinned commit down through each tree to the blob.
 */
export function verifiedObjectReader(
    repositoryRoot: string,
    gitPath: string
): (commit: string, path: string) => string {
    const env = trustedGitReadEnv();
    let objectFormatChecked = false;
    const trees = new Map<string, Map<string, { mode: string; id: string }>>();
    const commitTrees = new Map<string, string>();

    const readObject = (type: GitObjectType, id: string): Buffer => {
        const result = spawnSync(gitPath, ['cat-file', type, id], {
            cwd: repositoryRoot,
            env,
            shell: false,
            maxBuffer: 64 * 1024 * 1024,
        });
        if (result.error !== undefined) {
            throw result.error;
        }
        if (result.status !== 0) {
            throw new Error(result.stderr.toString().trim() || `git cat-file ${type} ${id} failed`);
        }
        const header = Buffer.from(`${type} ${String(result.stdout.length)}\0`);
        const actual = createHash('sha1').update(header).update(result.stdout).digest('hex');
        if (actual !== id) {
            throw new Error(`${type} object ${id} hashes to ${actual}; refusing to run a forged pinned source`);
        }
        return result.stdout;
    };

    const treeEntries = (id: string): Map<string, { mode: string; id: string }> => {
        const cached = trees.get(id);
        if (cached !== undefined) {
            return cached;
        }
        const raw = readObject('tree', id);
        const entries = new Map<string, { mode: string; id: string }>();
        let offset = 0;
        while (offset < raw.length) {
            const space = raw.indexOf(0x20, offset);
            const nul = raw.indexOf(0, space + 1);
            if (space === -1 || nul === -1 || nul + 21 > raw.length) {
                throw new Error(`tree object ${id} is malformed`);
            }
            entries.set(raw.subarray(space + 1, nul).toString('utf8'), {
                mode: raw.subarray(offset, space).toString('ascii'),
                id: raw.subarray(nul + 1, nul + 21).toString('hex'),
            });
            offset = nul + 21;
        }
        trees.set(id, entries);
        return entries;
    };

    const assertSha1Repository = () => {
        if (objectFormatChecked) {
            return;
        }
        const format = captureGit(repositoryRoot, gitPath, ['rev-parse', '--show-object-format']).trim();
        if (format !== 'sha1') {
            throw new Error(`repository object format is ${format}; the launcher verifies only sha1 objects`);
        }
        objectFormatChecked = true;
    };

    const commitTree = (commit: string): string => {
        const cached = commitTrees.get(commit);
        if (cached !== undefined) {
            return cached;
        }
        const tree = /^tree ([0-9a-f]{40})\n/u.exec(readObject('commit', commit).toString('latin1'))?.[1];
        if (tree === undefined) {
            throw new Error(`commit object ${commit} names no tree`);
        }
        commitTrees.set(commit, tree);
        return tree;
    };

    return (commit, path) => {
        assertSha1Repository();
        const components = path.split('/');
        let current = commitTree(commit);
        for (const [index, component] of components.entries()) {
            const entry = treeEntries(current).get(component);
            const last = index === components.length - 1;
            const expected = last ? entry?.mode === '100644' || entry?.mode === '100755' : entry?.mode === '40000';
            if (entry === undefined || !expected) {
                throw new Error(`${path} is not a regular file at ${commit}`);
            }
            current = entry.id;
        }
        return readObject('blob', current).toString('utf8');
    };
}

export function defaultPort(binding: TrustedLauncherBinding): TrustedSourcePort {
    return {
        resolveOriginMain: () => fetchOriginMain(binding).commit,
        readOriginSource: verifiedObjectReader(binding.primaryRoot, binding.gitPath),
        executeSnapshot: (command, args, snapshot) =>
            executeTrustedSnapshot(command, args, { ...snapshot, launcher: binding }),
    };
}

function parseCommand(value: string | undefined): TrustedGithubWriteCommand {
    if (
        value === 'deliver' ||
        value === 'issue:claim' ||
        value === 'issue:release' ||
        value === 'issue:migrate-status' ||
        value === 'issue:handback' ||
        value === 'issue:reconcile' ||
        value === 'session-board' ||
        value === 'lane:publish' ||
        value === 'lane:sync-parent' ||
        value === 'pr:supersede' ||
        value === 'review:accept' ||
        value === 'review:publish' ||
        value === 'review:publish:recover' ||
        value === 'review:repair' ||
        value === 'review:confirm' ||
        value === 'review:resolve' ||
        value === 'review:shadow-status' ||
        value === 'pr:retire' ||
        value === 'ruleset:harden' ||
        value === 'branch:prune' ||
        value === 'release:cut'
    ) {
        return value;
    }
    throw new Error(
        'usage: trustedGithubWriteBootstrap.ts <deliver|issue:claim|issue:release|issue:migrate-status|issue:handback|issue:reconcile|session-board|lane:publish|lane:sync-parent|pr:supersede|review:accept|review:publish|review:publish:recover|review:repair|review:confirm|review:resolve|review:shadow-status|pr:retire|ruleset:harden|branch:prune|release:cut> [args...]'
    );
}

async function main(): Promise<number> {
    const executingFile = fileURLToPath(import.meta.url);
    const launcherRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
    const command = parseCommand(process.argv[2]);
    const binding = resolveTrustedLauncherBinding(launcherRoot, process.env, command);
    const port = defaultPort(binding);
    const commit = port.resolveOriginMain();
    const originBootstrap = port.readOriginSource(commit, BOOTSTRAP_PATH);
    if (readFileSync(executingFile, 'utf8') !== originBootstrap) {
        throw new Error('protected primary launcher does not match its pinned origin/main snapshot');
    }
    return runTrustedGithubWriteCommandAtCommit(command, process.argv.slice(3), port, commit);
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
    void main().then(
        (code) => process.exit(code),
        (error: unknown) => {
            console.error(error instanceof Error ? error.message : error);
            process.exit(1);
        }
    );
}
