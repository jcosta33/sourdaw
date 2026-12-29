import { randomUUID } from 'node:crypto';

import {
    originAnswers,
    readServingCheckoutMarker,
    SOURDAW_E2E_PORT_ENV,
    SOURDAW_E2E_RUN_TOKEN_ENV,
} from '../e2eServerIdentity.ts';
import { sameCheckoutRoot } from '../guardRecoveryProof.ts';
import {
    clearGuardFailureReceiptIfUnchanged,
    isGuardFailureReason,
    writeGuardFailureReceipt,
    type ClearGuardFailureReceiptPorts,
    type GuardFailureReceipt,
    type GuardReceiptSnapshot,
} from '../guardFailureReceipt.ts';
import {
    pnpmScriptName,
    resolveDefaultMaxRssBytes,
    type ResourceProfile,
} from '../resourceGuardBudgets.ts';
import { isVerifiedE2eServerStop } from '../resourceGuardE2eStop.ts';
import {
    resolveRecoveryLintCommand,
    type ResolvedRecoveryLintCommand,
} from '../resourceGuardLintRecovery.ts';
import {
    createExplicitRecoveryProof,
    resolveRecoveryCwd,
    runTestFilterSelectionProof,
} from '../resourceGuardRecovery.ts';
import {
    assertReceiptLaneIdentity,
    resolveTestFilterRecovery,
    sameLaneIdentity,
    type ResolvedTestFilterRecovery,
} from '../resourceGuardTestFilterRecovery.ts';
import type { CliInput } from './cli-args.ts';
import { isCleanExit, type GuardedCommandInput, type GuardedCommandResult } from './contracts.ts';
import type { DetectedLane } from './lane.ts';
import {
    readGuardFailureReceiptAdoptingOrphans,
    type RecoverGuardFailureReceiptPorts,
} from './receipt.ts';
import { emitGuardedResult } from './run-result.ts';

export type RecoveryServerObservation = {
    observed: boolean;
    mismatch?: string;
};

type RecoveryMarkerReading =
    | { status: 'read'; marker: Awaited<ReturnType<typeof readServingCheckoutMarker>> }
    | { status: 'unavailable' };

async function readRecoveryMarker(origin: string): Promise<RecoveryMarkerReading> {
    try {
        return { status: 'read', marker: await readServingCheckoutMarker(origin) };
    } catch {
        return { status: 'unavailable' };
    }
}

export function observeRecoveryServer(
    origin: string,
    expectedRoot: string,
    runToken: string
): { finish: () => Promise<RecoveryServerObservation> } {
    let observed = false;
    let mismatch: string | undefined;
    let stopped = false;
    let inFlight: Promise<void> = Promise.resolve();
    const poll = async (): Promise<void> => {
        if (stopped) {
            return;
        }
        const reading = await readRecoveryMarker(origin);
        if (reading.status === 'unavailable') {
            return;
        }
        const marker = reading.marker;
        if (marker.root === null) {
            return;
        }
        if (!sameCheckoutRoot(marker.root, expectedRoot)) {
            mismatch = `${origin} serves ${marker.root}, not ${expectedRoot}`;
            return;
        }
        if (marker.runToken === runToken) {
            observed = true;
        } else {
            mismatch = `${origin} serves ${expectedRoot} without this run's marker; a server started outside this proof is occupying it`;
        }
    };
    const tick = () => {
        inFlight = inFlight.then(poll);
    };
    const timer = setInterval(tick, 250);
    tick();
    return {
        finish: async () => {
            stopped = true;
            clearInterval(timer);
            await inFlight;
            await poll();
            const observation: RecoveryServerObservation = { observed };
            if (mismatch !== undefined && !observed) {
                observation.mismatch = mismatch;
            }
            return observation;
        },
    };
}

export type RecoveryModeOptions = {
    cwd: string;
    detectLane: (cwd: string) => DetectedLane | undefined;
    runCommand: (input: GuardedCommandInput) => Promise<GuardedCommandResult>;
    assertModulesPreflight: (cwd: string) => void;
    clearReceiptPorts?: ClearGuardFailureReceiptPorts;
    recoverReadPorts?: RecoverGuardFailureReceiptPorts;
    log: (message: string) => void;
    error: (message: string) => void;
};

type RecoveryPlan = {
    input: CliInput;
    lane: DetectedLane;
    receipt: GuardFailureReceipt;
    snapshot: GuardReceiptSnapshot | undefined;
    recoveryCwd: string;
    testFilterRecovery: ResolvedTestFilterRecovery | undefined;
    explicitProof: ReturnType<typeof createExplicitRecoveryProof> | undefined;
    recoveryCommand: string;
    recoveryArgs: string[];
    resolvedProfile: ResourceProfile;
    maxRssBytes: number;
};

function validateRecoveryCombinations(input: CliInput): void {
    if (input.testFilterReplacement === undefined) {
        return;
    }
    if (input.lintTargetReplacements.length > 0) {
        throw new Error('--replace-test-filter cannot be combined with --replace-lint-target');
    }
    if (input.command !== '') {
        throw new Error('--replace-test-filter cannot be combined with an explicit recovery proof');
    }
}

function readRecoveryReceipt(
    lane: DetectedLane,
    options: RecoveryModeOptions
): GuardReceiptSnapshot | undefined {
    const recovered = readGuardFailureReceiptAdoptingOrphans(
        lane.primaryRoot,
        lane.laneName,
        options.recoverReadPorts
    );
    if (recovered.adoptedFromClaimPath !== undefined) {
        options.log(
            `guard: restored an orphaned guard-failure receipt for lane ${lane.laneName} from ${recovered.adoptedFromClaimPath}`
        );
    }
    return recovered.snapshot;
}

function handleMissingRecoveryReceipt(
    input: CliInput,
    lane: DetectedLane,
    options: RecoveryModeOptions
): number {
    if (input.testFilterReplacement !== undefined) {
        throw new Error('--replace-test-filter requires an active guard-failure receipt');
    }
    if (input.command !== '') {
        throw new Error('explicit recovery proof requires an active guard-failure receipt');
    }
    if (input.lintTargetReplacements.length > 0) {
        throw new Error('--replace-lint-target requires an active pnpm lint guard-failure receipt');
    }
    if (input.originalCwd !== undefined) {
        throw new Error('--original-cwd requires an active guard-failure receipt');
    }
    options.log(`guard: no active guard-failure receipt for lane ${lane.laneName}`);
    return 0;
}

function resolveRecoveryTestFilter(
    input: CliInput,
    receipt: GuardFailureReceipt,
    lane: DetectedLane
): ResolvedTestFilterRecovery | undefined {
    if (input.testFilterReplacement === undefined) {
        return undefined;
    }
    assertReceiptLaneIdentity(receipt, lane);
    return resolveTestFilterRecovery(receipt, input.testFilterReplacement);
}

function hasExplicitProofInput(input: CliInput, receipt: GuardFailureReceipt): boolean {
    const hasExplicitProof = input.command !== '';
    if (
        hasExplicitProof &&
        pnpmScriptName(receipt.command, receipt.args) !== 'dev' &&
        !(receipt.command === 'node' && receipt.args[0] === 'scripts/e2eDevServer.ts')
    ) {
        throw new Error(
            'explicit recovery proof is only valid for a recorded pnpm dev command or node scripts/e2eDevServer.ts PORT command'
        );
    }
    if (hasExplicitProof && input.lintTargetReplacements.length > 0) {
        throw new Error('--replace-lint-target cannot be combined with an explicit recovery proof');
    }
    return hasExplicitProof;
}

function resolveRecoveryTarget(
    input: CliInput,
    receipt: GuardFailureReceipt,
    lane: DetectedLane,
    recoveryCwd: string,
    testFilterRecovery: ResolvedTestFilterRecovery | undefined,
    hasExplicitProof: boolean
): ResolvedRecoveryLintCommand {
    if (testFilterRecovery !== undefined) {
        return {
            command: testFilterRecovery.command,
            args: testFilterRecovery.args,
            translatedFromRawQualityOxlint: false,
        };
    }
    if (hasExplicitProof) {
        return {
            command: input.command,
            args: input.args,
            translatedFromRawQualityOxlint: false,
        };
    }
    return resolveRecoveryLintCommand({
        receipt,
        replacements: input.lintTargetReplacements,
        cwd: recoveryCwd,
        laneRoot: lane.worktreePath,
    });
}

function resolveRecoveryProfile(input: CliInput, receipt: GuardFailureReceipt): ResourceProfile {
    if (input.explicitProfile) {
        return input.profile;
    }
    return receipt.profile as ResourceProfile;
}

function resolveRecoveryMaxRss(
    input: CliInput,
    receipt: GuardFailureReceipt,
    profile: ResourceProfile,
    command: string,
    args: string[],
    hasExplicitProof: boolean,
    translatedFromRawQualityOxlint: boolean
): number {
    const defaultRecoveryMaxRssBytes = resolveDefaultMaxRssBytes({ profile, command, args });
    let recoveryMaxRssBytes = receipt.maxRssBytes;
    if (input.maxRssBytes !== undefined) {
        recoveryMaxRssBytes = input.maxRssBytes;
    } else if (hasExplicitProof) {
        recoveryMaxRssBytes = defaultRecoveryMaxRssBytes;
    } else if (translatedFromRawQualityOxlint) {
        recoveryMaxRssBytes = Math.max(receipt.maxRssBytes, defaultRecoveryMaxRssBytes);
    }
    return recoveryMaxRssBytes;
}

function prepareRecoveryPlan(
    input: CliInput,
    lane: DetectedLane,
    receipt: GuardFailureReceipt,
    snapshot: GuardReceiptSnapshot | undefined,
    cwd: string,
    options: RecoveryModeOptions
): RecoveryPlan {
    const testFilterRecovery = resolveRecoveryTestFilter(input, receipt, lane);
    const recoveryCwd = resolveRecoveryCwd({
        receipt,
        originalCwd: input.originalCwd,
        invocationCwd: cwd,
        laneRoot: lane.worktreePath,
    });
    options.assertModulesPreflight(recoveryCwd);
    const hasExplicitProof = hasExplicitProofInput(input, receipt);
    const observesRecordedE2eServer =
        !hasExplicitProof &&
        input.lintTargetReplacements.length === 0 &&
        receipt.command === 'node' &&
        receipt.args[0] === 'scripts/e2eDevServer.ts';
    let explicitProof: ReturnType<typeof createExplicitRecoveryProof> | undefined;
    if (hasExplicitProof || observesRecordedE2eServer) {
        explicitProof = createExplicitRecoveryProof(receipt, recoveryCwd, lane.worktreePath);
    }
    const recoveryTarget = resolveRecoveryTarget(
        input,
        receipt,
        lane,
        recoveryCwd,
        testFilterRecovery,
        hasExplicitProof
    );
    const resolvedProfile = resolveRecoveryProfile(input, receipt);
    for (const replacement of input.lintTargetReplacements) {
        options.log(`guard: recovery lint target '${replacement.oldTarget}' -> '${replacement.newTarget}'`);
    }
    if (recoveryTarget.translatedFromRawQualityOxlint) {
        options.log(
            `guard: translating raw quality oxlint receipt to official baseline-aware '${recoveryTarget.command} ${recoveryTarget.args.join(' ')}'`
        );
    }
    options.log(
        `guard: executing recovery for lane ${lane.laneName} (${receipt.reason} at ${receipt.headSha.slice(0, 9)} during '${receipt.command} ${receipt.args.join(' ')}'${receipt.census === undefined ? '' : `; census: ${receipt.census}`})`
    );
    if (hasExplicitProof) {
        options.log(`guard: using explicit recovery proof '${recoveryTarget.command} ${recoveryTarget.args.join(' ')}'`);
    }
    const maxRssBytes = resolveRecoveryMaxRss(
        input,
        receipt,
        resolvedProfile,
        recoveryTarget.command,
        recoveryTarget.args,
        hasExplicitProof,
        recoveryTarget.translatedFromRawQualityOxlint
    );
    return {
        input,
        lane,
        receipt,
        snapshot,
        recoveryCwd,
        testFilterRecovery,
        explicitProof,
        recoveryCommand: recoveryTarget.command,
        recoveryArgs: recoveryTarget.args,
        resolvedProfile,
        maxRssBytes,
    };
}

function buildRecoveryInput(plan: RecoveryPlan, runToken: string | undefined): GuardedCommandInput {
    const recoveryInput: GuardedCommandInput = {
        command: plan.recoveryCommand,
        args: plan.recoveryArgs,
        profile: plan.resolvedProfile,
        maxRssBytes: plan.maxRssBytes,
        timeoutMs: plan.input.timeoutMs,
        diskReserveBytes: plan.input.diskReserveBytes,
        showOutput: plan.input.showOutput,
        cwd: plan.recoveryCwd,
    };
    if (plan.explicitProof !== undefined && runToken !== undefined) {
        recoveryInput.env = {
            ...process.env,
            [SOURDAW_E2E_PORT_ENV]: String(plan.explicitProof.port),
            [SOURDAW_E2E_RUN_TOKEN_ENV]: runToken,
        };
    }
    return recoveryInput;
}

async function runRecoveryTestFilterProof(
    plan: RecoveryPlan,
    options: RecoveryModeOptions
): Promise<number | undefined> {
    if (plan.testFilterRecovery === undefined) {
        return undefined;
    }
    const proofOutcome = await runTestFilterSelectionProof({
        recovery: plan.testFilterRecovery,
        lane: plan.lane,
        proofCwd: plan.lane.worktreePath,
        profile: plan.resolvedProfile,
        maxRssBytes: plan.maxRssBytes,
        timeoutMs: plan.input.timeoutMs,
        diskReserveBytes: plan.input.diskReserveBytes,
        showOutput: plan.input.showOutput,
        detectLaneCwd: options.cwd,
        detectLane: options.detectLane,
        runCommand: options.runCommand,
        emitGuardedResult,
        log: options.log,
        error: options.error,
    });
    if (proofOutcome.status === 'refused') {
        return proofOutcome.exitCode;
    }
    return undefined;
}

function handleRecoverySuccess(
    plan: RecoveryPlan,
    result: GuardedCommandResult,
    options: RecoveryModeOptions
): number {
    emitGuardedResult(plan.recoveryCommand, result, plan.input.showOutput);
    if (plan.testFilterRecovery !== undefined) {
        const laneAfterRun = options.detectLane(options.cwd);
        if (!sameLaneIdentity(plan.lane, laneAfterRun)) {
            options.error(
                `guard: corrected test-filter evidence is not at the current lane head; the guard-failure receipt for lane ${plan.lane.laneName} is preserved and remains unresolved`
            );
            return 1;
        }
        options.log(
            `guard: verified current lane head ${plan.lane.headSha}; clearing guard-failure receipt for lane ${plan.lane.laneName}`
        );
    }
    const cleared = clearGuardFailureReceiptIfUnchanged(
        plan.lane.primaryRoot,
        plan.lane.laneName,
        plan.receipt,
        {
            ...options.clearReceiptPorts,
            snapshot: plan.snapshot,
        }
    );
    if (cleared.status === 'cleared') {
        options.log(`guard: recovery succeeded; guard-failure receipt cleared for lane ${plan.lane.laneName}`);
        return 0;
    }
    if (cleared.status === 'absent') {
        options.log(`guard: recovery succeeded; guard-failure receipt already cleared for lane ${plan.lane.laneName}`);
        return 0;
    }
    if (cleared.status === 'mismatch') {
        options.error(
            `guard: recovery succeeded but the guard-failure receipt changed for lane ${plan.lane.laneName}; preserving the current receipt`
        );
        return 1;
    }
    options.error(
        `guard: recovery failed to clear the guard-failure receipt for lane ${plan.lane.laneName}: ${cleared.message}`
    );
    return 1;
}

function handleRecoveryFailure(
    plan: RecoveryPlan,
    result: GuardedCommandResult,
    options: RecoveryModeOptions
): number {
    if (
        plan.input.lintTargetReplacements.length === 0 &&
        plan.input.testFilterReplacement === undefined &&
        isGuardFailureReason(result.reason) &&
        result.refusedBeforeStart !== true
    ) {
        writeGuardFailureReceipt(plan.lane.primaryRoot, {
            ...plan.receipt,
            cwd: plan.recoveryCwd,
            headSha: plan.lane.headSha,
            failedAt: new Date().toISOString(),
            reason: result.reason,
            census: result.census,
            peakRssBytes: result.peakRssBytes,
            maxRssBytes: result.maxRssBytes,
            durationMs: result.durationMs,
        });
    }
    emitGuardedResult(plan.recoveryCommand, result, plan.input.showOutput);
    if (plan.testFilterRecovery !== undefined) {
        options.error(
            `guard: corrected test-filter recovery failed; the guard-failure receipt for lane ${plan.lane.laneName} is preserved and remains unresolved`
        );
    } else {
        options.error(`guard: recovery failed; lane ${plan.lane.laneName} remains stopped`);
    }
    return 1;
}

function handleRecoveryResult(
    plan: RecoveryPlan,
    result: GuardedCommandResult,
    observationResult: RecoveryServerObservation | undefined,
    options: RecoveryModeOptions
): number {
    if (plan.explicitProof !== undefined && observationResult !== undefined) {
        const { observed, mismatch } = observationResult;
        if (isCleanExit(result) && !observed) {
            emitGuardedResult(plan.recoveryCommand, result, plan.input.showOutput);
            options.error(
                `guard: explicit recovery proof did not verify the recorded dev server at ${plan.explicitProof.origin}; lane ${plan.lane.laneName} remains stopped${mismatch === undefined ? '' : `: ${mismatch}`}`
            );
            return 1;
        }
    }
    const stoppedVerifiedE2eServer =
        plan.receipt.command === 'node' &&
        observationResult !== undefined &&
        isVerifiedE2eServerStop(result, observationResult);
    if (isCleanExit(result) || stoppedVerifiedE2eServer) {
        return handleRecoverySuccess(plan, result, options);
    }
    return handleRecoveryFailure(plan, result, options);
}

export async function runGuardRecovery(
    input: CliInput,
    options: RecoveryModeOptions
): Promise<number> {
    const lane = options.detectLane(options.cwd);
    if (lane === undefined) {
        throw new Error('--recover must be run inside an author worktree');
    }
    validateRecoveryCombinations(input);
    const snapshot = readRecoveryReceipt(lane, options);
    const receipt = snapshot?.receipt;
    if (receipt === undefined) {
        return handleMissingRecoveryReceipt(input, lane, options);
    }
    const plan = prepareRecoveryPlan(input, lane, receipt, snapshot, options.cwd, options);
    if (
        plan.explicitProof !== undefined &&
        (await originAnswers(plan.explicitProof.origin))
    ) {
        options.error(
            `guard: explicit recovery proof requires the recorded origin unserved, but ${plan.explicitProof.origin} already answers; stop that server and retry; lane ${plan.lane.laneName} remains stopped`
        );
        return 1;
    }
    let runToken: string | undefined;
    let observation: ReturnType<typeof observeRecoveryServer> | undefined;
    if (plan.explicitProof !== undefined) {
        runToken = randomUUID();
        observation = observeRecoveryServer(plan.explicitProof.origin, plan.lane.worktreePath, runToken);
    }
    const refused = await runRecoveryTestFilterProof(plan, options);
    if (refused !== undefined) {
        return refused;
    }
    let result: GuardedCommandResult;
    let observationResult: RecoveryServerObservation | undefined;
    try {
        result = await options.runCommand(buildRecoveryInput(plan, runToken));
    } finally {
        observationResult = await observation?.finish();
    }
    return handleRecoveryResult(plan, result, observationResult, options);
}
