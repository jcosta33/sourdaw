/**
 * Risk policy half of the versioned review-dossier contract (#2999, spec #2995 AC-011).
 *
 * `planReviewRisk` derives, from a change's changed paths alone, which review stances that change
 * proportionally requires. `parseReviewRiskPlan` re-validates the `risk-plan.json` that
 * `review:prepare` writes, recomputing the stance union from `riskClasses` so a hand-edited plan can
 * neither widen nor narrow its own review. `reviewStanceFloor` turns a plan into the minimum number
 * of distinct stances a fresh reviewer publication must draw (ADR 0054).
 */

import { fail } from './prContract.ts';
import { isPersistedProjectStatePath } from './savedProjectStatePaths.ts';

import type { ReviewChangedPath } from './reviewDiffSummary.ts';

export const REVIEW_RISK_PLAN_FORMAT = 'risk-plan-v1';
export const REVIEW_SMALL_CHANGE_LINE_BUDGET = 200;

const REVIEW_RISK_CLASSES = [
    'docs-only',
    'small',
    'small-tooling',
    'ordinary',
    'test-only',
    'cross-domain',
    'realtime-audio',
    'native-security',
    'undo',
] as const;

export type ReviewRiskClass = (typeof REVIEW_RISK_CLASSES)[number];

const REVIEW_STANCE_IDS = [
    'correctness',
    'module-boundaries',
    'realtime-audio',
    'project-integrity-undo',
    'security-platform',
    'code-craft',
    'test-validity',
] as const;

export type ReviewStanceId = (typeof REVIEW_STANCE_IDS)[number];

export type ReviewRiskPlan = {
    format: typeof REVIEW_RISK_PLAN_FORMAT;
    pr: number;
    headSha: string;
    baseSha: string;
    riskClasses: ReviewRiskClass[];
    requiredStances: ReviewStanceId[];
    triggers: string[];
};

/**
 * The stances each class earns. `code-craft` is earned by exactly one class, `ordinary`; no class
 * contributes a stance outside its own entry, which is the omission rule AC-011 tests.
 */
const REQUIRED_STANCES: Record<ReviewRiskClass, readonly ReviewStanceId[]> = {
    'docs-only': ['correctness'],
    small: ['correctness', 'test-validity'],
    'small-tooling': ['correctness', 'module-boundaries', 'test-validity'],
    'test-only': ['test-validity'],
    ordinary: ['correctness', 'code-craft', 'module-boundaries', 'test-validity'],
    'cross-domain': ['correctness', 'module-boundaries', 'test-validity'],
    'realtime-audio': ['correctness', 'realtime-audio', 'test-validity'],
    'native-security': ['correctness', 'security-platform', 'test-validity'],
    undo: ['correctness', 'project-integrity-undo', 'test-validity'],
};

const REALTIME_AUDIO_PREFIXES = [
    'crates/daw-dsp/',
    'crates/daw-engine/',
    'src/modules/AudioEngine/',
    'src/modules/AudioRendering/',
    'src/modules/PluginHost/',
    'public/wasm/',
    'public/audio/worklets/',
] as const;
/** The generators and polyfills that emit the audio-thread worklet sources. */
const REALTIME_AUDIO_PATHS = [
    'scripts/buildWasmPackage.ts',
    'scripts/gen-daw-dsp-worklet.ts',
    'scripts/gen-scoring-worklet.ts',
    'scripts/gen-proof-chamber-worklet.ts',
    'scripts/workletPolyfills.ts',
] as const;
/**
 * Playback-timing surfaces (#3377 AC-009 calibration): the playhead scheduler, clip scheduling and
 * automation application are not on the audio thread, but a defect there moves what is heard and
 * when, so they earn the realtime-audio class the same way the DSP prefixes do.
 */
const REALTIME_TIMING_PREFIXES = [
    'src/modules/Transport/useCases/playheadScheduler/',
    'src/modules/Transport/useCases/scheduling/',
] as const;
const NATIVE_SECURITY_PREFIXES = ['electron/', 'crates/', '.github/workflows/'] as const;
/**
 * The Cargo workspace root: every crate, the DSP engine included, resolves its dependencies through
 * the root manifest and lockfile, so a dependency bump there moves both the audio engine and the
 * native shell however few lines it touches.
 */
const CARGO_WORKSPACE_PATHS = ['Cargo.lock', 'Cargo.toml'] as const;
/**
 * Native toolchain, dependency and packaging surfaces outside `electron/` and `crates/`: the Rust
 * toolchain and build flags, the JavaScript dependency manifests, the native addon build, the
 * packaging config with its fuse and entitlement wiring, the bundled sandboxed preload, the pinned
 * Electron runtime with its provenance check, the review tooling that admits CI or feeds the
 * review bundle, and the installer of the user launchd job that deletes delivered lane worktrees.
 * `.cargo/config` and `rust-toolchain` are the extensionless legacy names: Cargo
 * still reads `.cargo/config` and prefers it when both forms exist, and rustup reads
 * `rust-toolchain` and prefers it over `rust-toolchain.toml` in the same directory, so either name
 * overrides the pinned toolchain.
 */
const NATIVE_SECURITY_PATHS = [
    'scripts/buildWasmPackage.ts',
    'src/utils/desktopBridge.ts',
    '.github/CODEOWNERS',
    '.github/dependabot.yml',
    '.cargo/config.toml',
    '.cargo/config',
    'rust-toolchain.toml',
    'rust-toolchain',
    'package.json',
    'pnpm-workspace.yaml',
    'scripts/buildNativeAddon.ts',
    'scripts/ensurePinnedRustToolchain.sh',
    'scripts/prepareReviewEntry.ts',
    'electron-builder.yml',
    'scripts/flipElectronFuses.ts',
    'scripts/buildElectronPreload.ts',
    'scripts/electronRuntimeContract.ts',
    'scripts/checkElectronRuntimeProvenance.ts',
    'scripts/installCleanupLanes.ts',
    'scripts/cleanupLanesCli.ts',
] as const;
/** macOS entitlement files the packaging config signs with, `build/entitlements.mac.plist` and kin. */
const ENTITLEMENTS_PATTERN = /^build\/entitlements[^/]*\.plist$/u;
/**
 * Privileged governance-transition surfaces (#3377 AC-009 calibration): a change to any member of
 * the pinned-origin trusted-write closure set — the union of what the privileged commands run from
 * the snapshot — can move a privileged transition while classifying `small` on size alone. The
 * justification is set membership, not per-file execution: the declared closure is a deliberate
 * superset of what a command executes (type-only edges included), and the loader is declared though
 * it never mints a role identity. Listed explicitly rather than by prefix — most of `scripts/` is
 * unprivileged tooling — and a spec pins this list to the closure union in the trusted
 * command-closure manifest, so adding a file to a closure without listing it here reddens that spec.
 */
export const GOVERNANCE_TRANSITION_PATHS = [
    'scripts/acceptReview.ts',
    'scripts/canonicalRecord.ts',
    'scripts/claimTrackerIssue.ts',
    'scripts/cleanupLaneBookkeeping.ts',
    'scripts/cleanupLanes.ts',
    'scripts/confirmReviewRepairs.ts',
    'scripts/customLanePath.ts',
    'scripts/cutRelease.ts',
    'scripts/deliverGithubRest.ts',
    'scripts/healthGateProvenance.ts',
    'scripts/deliverLedgerMeasurement.ts',
    'scripts/deliverLedgerMeasurementShell.ts',
    'scripts/deliverCliArgs.ts',
    'scripts/uniqueKeyJson.ts',
    'scripts/deliveryReceipt.ts',
    'scripts/deliverPullRequest.ts',
    'scripts/delivery/contracts.ts',
    'scripts/delivery/delivery-cli.ts',
    'scripts/delivery/delivery-coordinator.ts',
    'scripts/delivery/delivery-flow.ts',
    'scripts/delivery/delivery-receipt-authority.ts',
    'scripts/delivery/delivery-receipt-recovery.ts',
    'scripts/delivery/delivery-receipt-state.ts',
    'scripts/delivery/delivery-receipt-store.ts',
    'scripts/delivery/delivery-validation.ts',
    'scripts/delivery/gate-matrix.ts',
    'scripts/delivery/gate-provenance.ts',
    'scripts/delivery/gate-required-checks.ts',
    'scripts/delivery/gate-validation.ts',
    'scripts/delivery/main-proof.ts',
    'scripts/delivery/merged-delivery.ts',
    'scripts/delivery/pull-request-inspection.ts',
    'scripts/delivery/shell-port.ts',
    'scripts/deliveryReviewAuthorization.ts',
    'scripts/deliveryGit.ts',
    'scripts/deliveryLockLegacyIncidents.ts',
    'scripts/deliveryRemoteInspection.ts',
    'scripts/e2eServerIdentity.ts',
    'scripts/evidenceSafety.ts',
    'scripts/findingLineage.ts',
    'scripts/gitAncestry.ts',
    'scripts/github-app/identity-permissions.ts',
    'scripts/github-app/credentials-jwt.ts',
    'scripts/github-app/request-retry-mint.ts',
    'scripts/github-app/authorization.ts',
    'scripts/github-app/child-env.ts',
    'scripts/github-app/child-processes.ts',
    'scripts/github-app/trusted-source.ts',
    'scripts/githubAppIdentity.ts',
    'scripts/guardFailureReceipt.ts',
    'scripts/guardRecoveryProof.ts',
    'scripts/handbackDeliveryProof.ts',
    'scripts/handbackTrackerAdmission.ts',
    'scripts/handbackTrackerIssue.ts',
    'scripts/handbackTrackerState.ts',
    'scripts/isolatedGitTransport.ts',
    'scripts/issueStatus.ts',
    'scripts/laneActivity.ts',
    'scripts/laneOperationProbe.ts',
    'scripts/lane-removal/contracts.ts',
    'scripts/lane-removal/targets.ts',
    'scripts/lane-removal/disposable.ts',
    'scripts/lane-removal/ownership.ts',
    'scripts/lane-removal/identity.ts',
    'scripts/lane-removal/removal.ts',
    'scripts/lane-removal/strand.ts',
    'scripts/lane-removal/shell.ts',
    'scripts/lane-removal/cli.ts',
    'scripts/laneRemovalFetch.ts',
    'scripts/laneRemovalOwnership.ts',
    'scripts/laneRemovalOwnershipStore.ts',
    'scripts/laneStackForkMarkers.ts',
    'scripts/lintLedgerCrossing.ts',
    'scripts/migrateTrackerStatus.ts',
    'scripts/migrateTrackerStatusArgs.ts',
    'scripts/trackerActiveClaimMigration.ts',
    'scripts/measurementRevisionHolders.ts',
    'scripts/pnpmModulesPreflight.ts',
    'scripts/pr-contract/shared.ts',
    'scripts/pr-contract/lane-contract.ts',
    'scripts/pr-contract/pull-request-body.ts',
    'scripts/pr-contract/publish-body.ts',
    'scripts/pr-contract/review-publication.ts',
    'scripts/pr-contract/supersession.ts',
    'scripts/pr-contract/adoption-record.ts',
    'scripts/pr-contract/adoption-ownership.ts',
    'scripts/pr-contract/adoption-operation.ts',
    'scripts/prContract.ts',
    'scripts/prSizeMeasurement.ts',
    'scripts/prepareReview.ts',
    'scripts/processSnapshot.ts',
    'scripts/pruneLedgerMeasurementBranches.ts',
    'scripts/pruneRemoteBranches.ts',
    'scripts/pruneRemoteBranchesGithub.ts',
    'scripts/pruneSupersededBranches.ts',
    'scripts/publishLane.ts',
    'scripts/publish-lane/contracts.ts',
    'scripts/publish-lane/cli-args.ts',
    'scripts/publish-lane/metadata.ts',
    'scripts/publish-lane/lane-selection.ts',
    'scripts/publish-lane/authorship.ts',
    'scripts/publish-lane/publication.ts',
    'scripts/publish-lane/github-queries.ts',
    'scripts/publish-lane/adoption.ts',
    'scripts/publish-lane/ports.ts',
    'scripts/publish-lane/sizeAdvice.ts',
    'scripts/formattingSizeAdvisory.ts',
    'scripts/pullRequestReadiness.ts',
    'scripts/publishReview.ts',
    'scripts/reviewAfterApproval.ts',
    'scripts/reviewPublicationShellPort.ts',
    'scripts/reviewPublicationEscalation.ts',
    'scripts/reviewPublicationRecoveryDocument.ts',
    'scripts/pullRequestMutationLock.ts',
    'scripts/pullRequestReviewState.ts',
    'scripts/reconcileTrackerIssue.ts',
    'scripts/reconstructReviewRounds.ts',
    'scripts/recoverDeliveryLock.ts',
    'scripts/recoverPublishReviewLock.ts',
    'scripts/releaseHistory.ts',
    'scripts/releaseTrackerIssue.ts',
    'scripts/releaseVersion.ts',
    'scripts/removeLane.ts',
    'scripts/repairReviewFinding.ts',
    'scripts/resolveThread.ts',
    'scripts/resumeUnpublishedLane.ts',
    'scripts/resumeUnpublishedLaneLocal.ts',
    'scripts/sharedGitConfig.ts',
    'scripts/resource-guard/cli-args.ts',
    'scripts/resource-guard/contracts.ts',
    'scripts/resource-guard/lane.ts',
    'scripts/resource-guard/lock-state.ts',
    'scripts/resource-guard/main.ts',
    'scripts/resource-guard/process-census.ts',
    'scripts/resource-guard/receipt.ts',
    'scripts/resource-guard/recovery.ts',
    'scripts/resource-guard/reservations.ts',
    'scripts/resource-guard/resource-bounds.ts',
    'scripts/resource-guard/run-command.ts',
    'scripts/resource-guard/run-monitor.ts',
    'scripts/resource-guard/run-result.ts',
    'scripts/resource-guard/session-admission.ts',
    'scripts/resourceGuard.ts',
    'scripts/resourceGuardAdmissionRoot.ts',
    'scripts/resourceGuardBudgets.ts',
    'scripts/resourceGuardCgroup.ts',
    'scripts/resourceGuardDisk.ts',
    'scripts/resourceGuardE2eStop.ts',
    'scripts/resourceGuardLintRecovery.ts',
    'scripts/resourceGuardProcessStart.ts',
    'scripts/resourceGuardProcessTree.ts',
    'scripts/resourceGuardRecovery.ts',
    'scripts/resourceGuardStorage.ts',
    'scripts/resourceGuardTestFilterRecovery.ts',
    'scripts/retirePullRequest.ts',
    'scripts/retirementRecord.ts',
    'scripts/reviewApprovalContext.ts',
    'scripts/reviewPolicyMarker.ts',
    'scripts/reviewGeneralDossier.ts',
    'scripts/reviewGeneralPublication.ts',
    'scripts/reviewApprovalFormat.ts',
    'scripts/reviewBundleLocator.ts',
    'scripts/reviewBundleRecovery.ts',
    'scripts/reviewCommentDiffPreflight.ts',
    'scripts/reviewDiffSummary.ts',
    'scripts/reviewDocumentParser.ts',
    'scripts/reviewDossier.ts',
    'scripts/reviewDossierBindings.ts',
    'scripts/reviewDossierChain.ts',
    'scripts/reviewDossierPublication.ts',
    'scripts/reviewDossierReassessed.ts',
    'scripts/reviewDossierViews.ts',
    'scripts/reviewPublicationBinding.ts',
    'scripts/reviewApprovalAuthorization.ts',
    'scripts/reviewFreshAdmission.ts',
    'scripts/reviewPublicationLegacyIncidents.ts',
    'scripts/reviewPublicationReceiptAdoption.ts',
    'scripts/reviewPublicationRecoveryBinding.ts',
    'scripts/reviewPublicationRecoveryReceipt.ts',
    'scripts/reviewPublicationRemoteInspection.ts',
    'scripts/reviewRepair.ts',
    'scripts/reviewRiskPolicy.ts',
    'scripts/reviewRoundEscalation.ts',
    'scripts/reviewShadowStatus.ts',
    'scripts/reviewStructuralAdmission.ts',
    'scripts/reviewerModelDiversity.ts',
    'scripts/rulesetHardening.ts',
    'scripts/savedProjectStatePaths.ts',
    'scripts/sessionBoard.ts',
    'scripts/sessionBoardGithub.ts',
    'scripts/stackedLanes.ts',
    'scripts/supersede-pr/contracts.ts',
    'scripts/supersede-pr/validators.ts',
    'scripts/supersede-pr/lineage.ts',
    'scripts/supersede-pr/markers.ts',
    'scripts/supersede-pr/parent-binding.ts',
    'scripts/supersede-pr/provenance.ts',
    'scripts/supersede-pr/stacked-proof.ts',
    'scripts/supersede-pr/compensation.ts',
    'scripts/supersede-pr/operation.ts',
    'scripts/supersede-pr/cli.ts',
    'scripts/supersedePullRequest.ts',
    'scripts/supersedePullRequestGh.ts',
    'scripts/supersedeStaleLineageRecovery.ts',
    'scripts/supersessionReceipt.ts',
    'scripts/syncParentFailureAccounting.ts',
    'scripts/syncParentFailureManifest.ts',
    'scripts/syncParentLane.ts',
    'scripts/testInstructionValidation.ts',
    'scripts/tokenBearingChildPlacement.ts',
    'scripts/trackerIssueReconciliation.ts',
    'scripts/trackerIssueHandback.ts',
    'scripts/trackerStatusMigration.ts',
    'scripts/trackerStatusMigrationGh.ts',
    'scripts/trackerStatusResumeApply.ts',
    'scripts/trustedLauncherBinding.ts',
    'scripts/trustedGithubWriteBootstrap.ts',
    'scripts/trusted-github/command-closures.ts',
    'scripts/trusted-github/command-closures.json',
    'scripts/trusted-github/gate-workflow.ts',
    'scripts/trusted-github/import-scan.ts',
    'scripts/trusted-github/runtime.ts',
    'scripts/trusted-github/snapshot-runner.ts',
    'scripts/trusted-github/source-graph.ts',
    'scripts/trusted-github/source-lexer.ts',
    'scripts/wasm-artifacts.ts',
    'scripts/wasmToolchainPins.ts',
    'scripts/workspaceManifestFingerprint.ts',
] as const;
const CROSS_CUTTING_PREFIXES = ['src/app/', 'src/infra/', 'src/helpers/', 'src/utils/'] as const;
const MODULES_PREFIX = 'src/modules/';

const REVIEW_RISK_CLASS_SET: ReadonlySet<string> = new Set(REVIEW_RISK_CLASSES);
const REVIEW_STANCE_ID_SET: ReadonlySet<string> = new Set(REVIEW_STANCE_IDS);

type RiskFinding = { riskClass: ReviewRiskClass; triggers: string[] };

function isReviewRiskClass(value: string): value is ReviewRiskClass {
    return REVIEW_RISK_CLASS_SET.has(value);
}

function isReviewStanceId(value: string): value is ReviewStanceId {
    return REVIEW_STANCE_ID_SET.has(value);
}

function earnedStances(riskClasses: readonly ReviewRiskClass[]): ReviewStanceId[] {
    const stances = new Set<ReviewStanceId>();
    for (const riskClass of riskClasses) {
        for (const stance of REQUIRED_STANCES[riskClass]) {
            stances.add(stance);
        }
    }
    return [...stances].sort();
}

/**
 * One classifiable path side: a record's destination, or — on a rename record — its source. A rename
 * is one changed file counted once, but its source classifies under its own group exactly as the
 * delete+add form's deleted record does, so a move out of a specialist tree earns that tree's classes.
 */
type PathSide = Pick<ReviewChangedPath, 'path' | 'group'>;

/**
 * Repository-control paths classify as handwritten whatever the diff summary groups them as: a
 * workflow named `*.test.yml` or a `.github/` template is never a test or a document to review
 * lightly, so it can neither plan `test-only` or `docs-only` nor skip the specialist classes.
 */
const ALWAYS_HANDWRITTEN_PREFIXES = ['.github/'] as const;

/**
 * A file under `docs/` that is not prose, such as a generator script or data, is grouped as docs by
 * the diff summary but runs or feeds tooling, so it is reviewed like handwritten code.
 */
function isReviewedCodeSide(side: PathSide): boolean {
    return side.group === 'handwritten' || (side.group === 'docs' && !isDocsProse(side));
}

function riskSide(side: PathSide): PathSide {
    const controlled = ALWAYS_HANDWRITTEN_PREFIXES.some((prefix) => side.path.startsWith(prefix));
    return controlled ? { path: side.path, group: 'handwritten' } : side;
}

function sidesOf(entry: ReviewChangedPath): readonly PathSide[] {
    const sides = entry.previous === undefined ? [entry] : [entry, entry.previous];
    return sides.map(riskSide);
}

function prefixTriggers(rule: string, prefixes: readonly string[], sides: readonly PathSide[]): string[] {
    return prefixes
        .filter((prefix) => sides.some((side) => side.path.startsWith(prefix)))
        .map((prefix) => `${rule}:${prefix}`);
}

function exactTriggers(rule: string, exactPaths: readonly string[], sides: readonly PathSide[]): string[] {
    return exactPaths.filter((exact) => sides.some((side) => side.path === exact)).map((exact) => `${rule}:${exact}`);
}

function realtimeAudioFindings(sides: readonly PathSide[]): RiskFinding[] {
    const triggers = [
        ...prefixTriggers('realtime-audio', REALTIME_AUDIO_PREFIXES, sides),
        ...prefixTriggers('realtime-audio', REALTIME_TIMING_PREFIXES, sides),
        ...exactTriggers('realtime-audio', REALTIME_AUDIO_PATHS, sides),
        ...exactTriggers('realtime-audio', CARGO_WORKSPACE_PATHS, sides),
    ];
    return triggers.length === 0 ? [] : [{ riskClass: 'realtime-audio', triggers }];
}

function nativeSecurityFindings(sides: readonly PathSide[]): RiskFinding[] {
    const triggers = [
        ...prefixTriggers('native-security', NATIVE_SECURITY_PREFIXES, sides),
        ...exactTriggers('native-security', NATIVE_SECURITY_PATHS, sides),
        ...exactTriggers('native-security', CARGO_WORKSPACE_PATHS, sides),
        ...sides.filter((side) => ENTITLEMENTS_PATTERN.test(side.path)).map((side) => `native-security:${side.path}`),
        ...exactTriggers('native-security', GOVERNANCE_TRANSITION_PATHS, sides),
    ];
    return triggers.length === 0 ? [] : [{ riskClass: 'native-security', triggers }];
}

/** Project persistence earns the `undo` class however small the diff (#3377); undo paths are a subset. */
function undoFindings(sides: readonly PathSide[]): RiskFinding[] {
    const triggers = sides.filter((side) => isPersistedProjectStatePath(side.path)).map((side) => `undo:${side.path}`);
    return triggers.length === 0 ? [] : [{ riskClass: 'undo', triggers }];
}

function moduleDomain(path: string): string | undefined {
    if (!path.startsWith(MODULES_PREFIX)) {
        return undefined;
    }
    const domain = path.slice(MODULES_PREFIX.length).split('/')[0];
    return domain === undefined || domain === '' ? undefined : domain;
}

function spansMultipleSurfaces(sides: readonly PathSide[]): boolean {
    const domains = new Set<string>();
    let hasCrossCuttingPath = false;
    for (const side of sides) {
        const domain = moduleDomain(side.path);
        if (domain !== undefined) {
            domains.add(domain);
        }
        if (CROSS_CUTTING_PREFIXES.some((prefix) => side.path.startsWith(prefix))) {
            hasCrossCuttingPath = true;
        }
    }
    return domains.size > 1 || (domains.size > 0 && hasCrossCuttingPath);
}

function crossDomainFindings(sides: readonly PathSide[]): RiskFinding[] {
    if (!spansMultipleSurfaces(sides)) {
        return [];
    }
    return [{ riskClass: 'cross-domain', triggers: ['cross-domain:multiple-surfaces'] }];
}

/**
 * A small change keeps the light two-stance class only as product code: every handwritten side is
 * under `src/`, or there is none (a generated-only change). Small tooling, configuration, build or
 * server changes have no product surface to bound their reach, so they review like larger ones.
 */
function sizeFinding(paths: readonly ReviewChangedPath[]): RiskFinding {
    const lines = paths.reduce((total, entry) => total + entry.added + entry.deleted, 0);
    if (lines <= REVIEW_SMALL_CHANGE_LINE_BUDGET) {
        const handwritten = paths.flatMap((entry) => sidesOf(entry).filter(isReviewedCodeSide));
        if (handwritten.every((side) => side.path.startsWith('src/'))) {
            return { riskClass: 'small', triggers: [`small:handwritten-lines<=${REVIEW_SMALL_CHANGE_LINE_BUDGET}`] };
        }
        return {
            riskClass: 'small-tooling',
            triggers: [`small-tooling:handwritten-lines<=${REVIEW_SMALL_CHANGE_LINE_BUDGET}:outside-src`],
        };
    }
    return { riskClass: 'ordinary', triggers: [`ordinary:handwritten-lines>${REVIEW_SMALL_CHANGE_LINE_BUDGET}`] };
}

/**
 * The specialist surfaces are what a path touches, not who wrote it: a lockfile or rebuilt wasm
 * artifact under a specialist tree changes what that tree runs, so generated sides earn the
 * realtime-audio, native-security and undo classes exactly as handwritten ones do. Cross-domain
 * spread stays a handwritten-code measure.
 */
function specialistFindings(handwritten: readonly PathSide[], shipped: readonly PathSide[]): RiskFinding[] {
    return [
        ...realtimeAudioFindings(shipped),
        ...nativeSecurityFindings(shipped),
        ...undoFindings(shipped),
        ...crossDomainFindings(handwritten),
    ];
}

function sidesInGroups(paths: readonly ReviewChangedPath[], groups: readonly ReviewChangedPath['group'][]): PathSide[] {
    return paths.flatMap((entry) => sidesOf(entry).filter((side) => groups.includes(side.group)));
}

function decideFindings(paths: readonly ReviewChangedPath[]): RiskFinding[] {
    // A side joins the classification under its own group, so a rename record contributes its
    // source side even when the destination landed elsewhere; the size budget still counts one
    // numstat record once, so a record with either side handwritten counts its lines once.
    const findings = specialistFindings(
        sidesInGroups(paths, ['handwritten']),
        sidesInGroups(paths, ['handwritten', 'generated'])
    );
    if (findings.length > 0) {
        return findings;
    }
    const handwritten = paths.filter((entry) => sidesOf(entry).some(isReviewedCodeSide));
    return [sizeFinding(handwritten)];
}

function allSidesInGroup(paths: readonly ReviewChangedPath[], group: ReviewChangedPath['group']): boolean {
    return paths.length > 0 && paths.every((entry) => sidesOf(entry).every((side) => side.group === group));
}

/**
 * `docs-only` is prose alone: Markdown outside `public/`, which ships to users. The docs group also
 * holds any file under `docs/`, such as scripts and data, which earn an ordinary size class.
 */
function isDocsProse(side: PathSide): boolean {
    return /\.mdx?$/u.test(side.path) && !side.path.startsWith('public/');
}

function classifyFindings(paths: readonly ReviewChangedPath[]): RiskFinding[] {
    if (allSidesInGroup(paths, 'tests')) {
        return [{ riskClass: 'test-only', triggers: ['test-only:all-paths-are-tests'] }];
    }
    if (allSidesInGroup(paths, 'docs') && paths.every((entry) => sidesOf(entry).every(isDocsProse))) {
        return [{ riskClass: 'docs-only', triggers: ['docs-only:all-paths-are-docs'] }];
    }
    return decideFindings(paths);
}

export function planReviewRisk(input: {
    pr: number;
    headSha: string;
    baseSha: string;
    paths: readonly ReviewChangedPath[];
}): ReviewRiskPlan {
    const findings = classifyFindings(input.paths);
    const riskClasses = findings.map((finding) => finding.riskClass).sort();
    return {
        format: REVIEW_RISK_PLAN_FORMAT,
        pr: input.pr,
        headSha: input.headSha,
        baseSha: input.baseSha,
        riskClasses,
        requiredStances: earnedStances(riskClasses),
        triggers: [...new Set(findings.flatMap((finding) => finding.triggers))].sort(),
    };
}

/**
 * Classes whose own review is narrow enough for a fixed floor below three. Every other plan needs
 * three distinct stances, or every stance its classes earn when they earn fewer.
 */
const FIXED_STANCE_FLOORS: Partial<Record<ReviewRiskClass, number>> = {
    'docs-only': 1,
    'test-only': 1,
    small: 2,
};
const DEFAULT_STANCE_FLOOR = 3;

/** The minimum number of distinct stances a fresh reviewer publication on this plan must draw. */
export function reviewStanceFloor(plan: Pick<ReviewRiskPlan, 'riskClasses'>): number {
    const [only] = plan.riskClasses;
    const fixed = plan.riskClasses.length === 1 && only !== undefined ? FIXED_STANCE_FLOORS[only] : undefined;
    return fixed ?? Math.min(DEFAULT_STANCE_FLOOR, earnedStances(plan.riskClasses).length);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readEntries(record: Record<string, unknown>, field: string): readonly unknown[] {
    const value = record[field];
    if (!Array.isArray(value)) {
        fail(`review risk plan ${field} must be an array`);
    }
    if (value.length === 0) {
        fail(`review risk plan ${field} must not be empty`);
    }
    return value;
}

function assertSortedUnique(field: string, values: readonly string[]): void {
    let previous: string | undefined;
    for (const value of values) {
        if (value === previous) {
            fail(`review risk plan ${field} must not contain duplicates`);
        }
        if (previous !== undefined && value < previous) {
            fail(`review risk plan ${field} must be sorted`);
        }
        previous = value;
    }
}

function readStrings(record: Record<string, unknown>, field: string): string[] {
    const values: string[] = [];
    for (const entry of readEntries(record, field)) {
        if (typeof entry !== 'string' || entry.trim() === '') {
            fail(`review risk plan ${field} must contain only non-empty strings`);
        }
        values.push(entry);
    }
    assertSortedUnique(field, values);
    return values;
}

function readIdentity(record: Record<string, unknown>, field: string): string {
    const value = record[field];
    if (typeof value !== 'string' || value.trim() === '') {
        fail(`review risk plan ${field} must be a non-empty string`);
    }
    return value;
}

function readRiskClasses(record: Record<string, unknown>): ReviewRiskClass[] {
    const riskClasses: ReviewRiskClass[] = [];
    for (const value of readStrings(record, 'riskClasses')) {
        if (!isReviewRiskClass(value)) {
            fail(`review risk plan riskClasses contains an unknown class: ${value}`);
        }
        riskClasses.push(value);
    }
    return riskClasses;
}

function readStanceIds(record: Record<string, unknown>): ReviewStanceId[] {
    const stances: ReviewStanceId[] = [];
    for (const value of readStrings(record, 'requiredStances')) {
        if (!isReviewStanceId(value)) {
            fail(`review risk plan requiredStances contains an unknown stance: ${value}`);
        }
        stances.push(value);
    }
    return stances;
}

export function parseReviewRiskPlan(value: unknown): ReviewRiskPlan {
    if (!isRecord(value)) {
        fail('review risk plan must be an object');
    }
    if (value.format !== REVIEW_RISK_PLAN_FORMAT) {
        fail(`review risk plan format must be ${REVIEW_RISK_PLAN_FORMAT}`);
    }
    const pr = value.pr;
    if (typeof pr !== 'number' || !Number.isSafeInteger(pr) || pr <= 0) {
        fail('review risk plan pr must be a positive integer');
    }
    const headSha = readIdentity(value, 'headSha');
    const baseSha = readIdentity(value, 'baseSha');
    const riskClasses = readRiskClasses(value);
    const requiredStances = readStanceIds(value);
    const earned = new Set(earnedStances(riskClasses));
    const provided = new Set(requiredStances);
    if (earned.size !== provided.size || [...provided].some((stance) => !earned.has(stance))) {
        fail('review risk plan requiredStances must equal the stances its riskClasses earn');
    }
    return {
        format: REVIEW_RISK_PLAN_FORMAT,
        pr,
        headSha,
        baseSha,
        riskClasses,
        requiredStances,
        triggers: readStrings(value, 'triggers'),
    };
}
