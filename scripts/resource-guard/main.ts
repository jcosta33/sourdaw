import { realpathSync } from 'node:fs';

import {
    clearGuardFailureReceiptIfUnchanged,
    guardFailureReceiptPath,
    GUARD_FAILURES_DIR,
    isGuardFailureReason,
    readReceiptSnapshot,
    writeGuardFailureReceipt,
    type ClearGuardFailureReceiptPorts,
    type GuardFailureReason,
    type GuardFailureReceipt,
    type GuardReceiptSnapshot,
} from '../guardFailureReceipt.ts';
import { assertCurrentCheckoutModulesBelongToCheckout } from '../pnpmModulesPreflight.ts';
import { canonicalPath } from '../prContract.ts';
import { doesBaselineAwareLintDischargeReceipt } from '../resourceGuardLintRecovery.ts';

import { parseCliArgs, type CliInput } from './cli-args.ts';
import { detectAuthorLane, hasExplicitTarget, type DetectedLane } from './lane.ts';
import { runGuardRecovery, type RecoveryModeOptions } from './recovery.ts';
import { runGuardedCommand } from './run-command.ts';
import { emitGuardedResult } from './run-result.ts';

import type { GuardedCommandResult } from './contracts.ts';
import type { RecoverGuardFailureReceiptPorts } from './receipt.ts';

type NormalModeOptions = {
    cwd: string;
    detectLane: (cwd: string) => DetectedLane | undefined;
    runCommand: typeof runGuardedCommand;
    assertModulesPreflight: (cwd: string) => void;
    clearReceiptPorts?: ClearGuardFailureReceiptPorts;
    log: (message: string) => void;
    error: (message: string) => void;
};

function clearDischargedReceipt(
    lane: DetectedLane,
    existingReceipt: GuardFailureReceipt,
    existingSnapshot: GuardReceiptSnapshot | undefined,
    options: NormalModeOptions
): number | undefined {
    const cleared = clearGuardFailureReceiptIfUnchanged(lane.primaryRoot, lane.laneName, existingReceipt, {
        ...options.clearReceiptPorts,
        snapshot: existingSnapshot,
    });
    if (cleared.status === 'cleared') {
        options.log(`guard: failure resolved by committed change ${lane.headSha.slice(0, 9)}; receipt cleared`);
        return undefined;
    }
    if (cleared.status === 'absent') {
        options.log(
            `guard: failure resolved by committed change ${lane.headSha.slice(0, 9)}; no guard-failure receipt to clear`
        );
        return undefined;
    }
    if (cleared.status === 'mismatch') {
        options.error(
            `guard: failure resolved by committed change but the guard-failure receipt changed for lane ${lane.laneName}; preserving the current receipt`
        );
        return 1;
    }
    options.error(`guard: failed to clear the guard-failure receipt for lane ${lane.laneName}: ${cleared.message}`);
    return 1;
}

function handleSuccessfulLaneResult(
    input: CliInput,
    lane: DetectedLane,
    commandCwd: string,
    existingReceipt: GuardFailureReceipt | undefined,
    existingSnapshot: GuardReceiptSnapshot | undefined,
    options: NormalModeOptions
): number | undefined {
    if (existingReceipt === undefined) {
        return undefined;
    }
    const matchesExisting =
        existingReceipt.cwd === commandCwd &&
        existingReceipt.command === input.command &&
        existingReceipt.args.length === input.args.length &&
        existingReceipt.args.every((arg, index) => arg === input.args[index]);
    const dischargesExisting =
        matchesExisting ||
        doesBaselineAwareLintDischargeReceipt({
            receipt: existingReceipt,
            command: input.command,
            args: input.args,
            commandCwd,
            laneRoot: lane.worktreePath,
        });
    if (dischargesExisting) {
        return clearDischargedReceipt(lane, existingReceipt, existingSnapshot, options);
    }
    return undefined;
}

function recordGuardFailure(
    input: CliInput,
    lane: DetectedLane,
    commandCwd: string,
    existingReceipt: GuardFailureReceipt | undefined,
    result: GuardedCommandResult,
    reason: GuardFailureReason,
    options: NormalModeOptions
): void {
    let original = existingReceipt?.original;
    if (existingReceipt === undefined) {
        const evidence =
            result.cleanupEvidence ??
            ({
                phase: 'unavailable',
                run: null,
                process: 'unknown',
                storage: 'unavailable',
            } as const);
        original = { reason, ...evidence };
    }
    const receipt: GuardFailureReceipt = {
        version: 1,
        lane: lane.laneName,
        branch: lane.branch,
        headSha: lane.headSha,
        failedAt: new Date().toISOString(),
        reason,
        census: result.census,
        command: input.command,
        args: input.args,
        cwd: commandCwd,
        profile: input.profile,
        peakRssBytes: result.peakRssBytes,
        maxRssBytes: result.maxRssBytes,
        durationMs: result.durationMs,
    };
    if (original !== undefined) {
        receipt.original = original;
    }
    if (reason === 'monitor' && result.monitorStop !== undefined) {
        receipt.monitorStop = result.monitorStop;
    }
    const originalMonitorStop =
        existingReceipt === undefined ? receipt.monitorStop : existingReceipt.originalMonitorStop;
    if (originalMonitorStop !== undefined) {
        receipt.originalMonitorStop = originalMonitorStop;
    }
    writeGuardFailureReceipt(lane.primaryRoot, receipt);
    options.error(
        `guard: recorded guard-failure receipt in ${GUARD_FAILURES_DIR}/${lane.laneName}.json; lane is stopped`
    );
}

function handleLaneResult(
    input: CliInput,
    lane: DetectedLane,
    commandCwd: string,
    existingReceipt: GuardFailureReceipt | undefined,
    existingSnapshot: GuardReceiptSnapshot | undefined,
    result: GuardedCommandResult,
    options: NormalModeOptions
): number | undefined {
    if (result.code === 0 && result.reason === undefined) {
        return handleSuccessfulLaneResult(input, lane, commandCwd, existingReceipt, existingSnapshot, options);
    }
    if (isGuardFailureReason(result.reason) && result.refusedBeforeStart !== true) {
        recordGuardFailure(input, lane, commandCwd, existingReceipt, result, result.reason, options);
    }
    return undefined;
}

async function runGuardedInvocation(input: CliInput, options: NormalModeOptions): Promise<number> {
    if (input.requireTarget && !hasExplicitTarget(input.args)) {
        throw new Error('target required; specify an affected file, crate, or filter');
    }

    const commandCwd = canonicalPath(options.cwd, realpathSync);
    options.assertModulesPreflight(commandCwd);

    const lane = options.detectLane(options.cwd);
    let existingReceipt: GuardFailureReceipt | undefined;
    let existingSnapshot: GuardReceiptSnapshot | undefined;
    if (lane !== undefined) {
        existingSnapshot = readReceiptSnapshot(guardFailureReceiptPath(lane.primaryRoot, lane.laneName));
        existingReceipt = existingSnapshot?.receipt;
        if (existingReceipt !== undefined && lane.headSha === existingReceipt.headSha) {
            throw new Error(
                `guard: refusing verification: active guard-failure receipt exists for lane ${lane.laneName} (${existingReceipt.reason} at ${existingReceipt.headSha.slice(0, 9)} during '${existingReceipt.command} ${existingReceipt.args.join(' ')}'). A timeout, RSS kill, or memory-monitor failure is a stop. Commit a relevant change or run 'pnpm guard --recover' before re-verifying.`
            );
        }
    }

    const result = await options.runCommand({
        command: input.command,
        args: input.args,
        profile: input.profile,
        maxRssBytes: input.maxRssBytes,
        timeoutMs: input.timeoutMs,
        diskReserveBytes: input.diskReserveBytes,
        showOutput: input.showOutput,
        cwd: commandCwd,
    });

    if (lane !== undefined) {
        const handled = handleLaneResult(input, lane, commandCwd, existingReceipt, existingSnapshot, result, options);
        if (handled !== undefined) {
            return handled;
        }
    }

    return emitGuardedResult(input.command, result, input.showOutput);
}

export async function main(
    argv: string[] = process.argv.slice(2),
    options: {
        cwd?: string;
        detectLane?: (cwd: string) => DetectedLane | undefined;
        runCommand?: typeof runGuardedCommand;
        assertModulesPreflight?: (cwd: string) => void;
        clearReceiptPorts?: ClearGuardFailureReceiptPorts;
        recoverReadPorts?: RecoverGuardFailureReceiptPorts;
        log?: (message: string) => void;
        error?: (message: string) => void;
    } = {}
): Promise<number> {
    const cwd = options.cwd ?? process.cwd();
    const detectLane = options.detectLane ?? detectAuthorLane;
    const runCommand = options.runCommand ?? runGuardedCommand;
    const assertModulesPreflight = options.assertModulesPreflight ?? assertCurrentCheckoutModulesBelongToCheckout;
    const log = options.log ?? console.log;
    const error = options.error ?? console.error;

    try {
        const input = parseCliArgs(argv);
        if (input.recover) {
            const recoveryOptions: RecoveryModeOptions = {
                cwd,
                detectLane,
                runCommand,
                assertModulesPreflight,
                clearReceiptPorts: options.clearReceiptPorts,
                recoverReadPorts: options.recoverReadPorts,
                log,
                error,
            };
            return await runGuardRecovery(input, recoveryOptions);
        }
        const normalOptions: NormalModeOptions = {
            cwd,
            detectLane,
            runCommand,
            assertModulesPreflight,
            clearReceiptPorts: options.clearReceiptPorts,
            log,
            error,
        };
        return await runGuardedInvocation(input, normalOptions);
    } catch (error_) {
        error(error_ instanceof Error ? error_.message : String(error_));
        return 1;
    }
}
