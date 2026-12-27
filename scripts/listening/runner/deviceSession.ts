import { writeSync } from 'node:fs';

import {
    stopAppTree,
    stopLaunchedApp,
    treeDependencies,
    type KnownProcesses,
    type LaunchState,
    type ListSpawn,
    type TreeDependencies,
    type TreeStop,
} from './appProcessTree';
import { BLACKHOLE_DEVICE, setDefaultOutput, type DeviceSnapshot } from './audioDevices';
import { describeError } from './harnessError';
import { HELD_OUTPUT_ADVICE, RESTORE_COMMAND, writePendingRestore, type PendingRestore } from './pendingRestore';

import type { HeldLock } from './lockFile';

export type DeviceRestore = { ok: boolean; readBack: string | null; error: string | null };

export type SwitchOptions = {
    /** Caps each SwitchAudioSource call; the emergency path passes a short cap. */
    timeoutMs?: number;
    log?: (line: string) => void;
    /** The switch itself; a double in specs. */
    set?: (name: string, timeoutMs?: number) => string;
};

function consoleLine(line: string): void {
    console.error(line);
}

/** Puts the default output back and verifies the read-back. Never throws: it runs in cleanup paths. */
export function restoreOutput(snapshot: DeviceSnapshot, options: SwitchOptions = {}): DeviceRestore {
    const log = options.log ?? consoleLine;
    let result: DeviceRestore;
    try {
        const readBack = (options.set ?? setDefaultOutput)(snapshot.output, options.timeoutMs);
        result = { ok: readBack === snapshot.output, readBack, error: null };
    } catch (error) {
        result = { ok: false, readBack: null, error: describeError(error) };
    }
    if (result.ok) {
        log(`Default output restored to "${snapshot.output}".`);
    } else {
        log(
            `DEFAULT OUTPUT RESTORE FAILED: wanted "${snapshot.output}", read back "${String(result.readBack)}" (${result.error ?? 'mismatch'}). The pending-restore record stays: run \`${RESTORE_COMMAND}\`, or reset it by hand.`
        );
    }
    return result;
}

/** Switches the default output to BlackHole; used when the app's processes may still be alive. */
export function holdOnBlackHole(options: SwitchOptions = {}): DeviceRestore {
    try {
        const readBack = (options.set ?? setDefaultOutput)(BLACKHOLE_DEVICE, options.timeoutMs);
        return { ok: readBack === BLACKHOLE_DEVICE, readBack, error: null };
    } catch (error) {
        return { ok: false, readBack: null, error: describeError(error) };
    }
}

/**
 * Switches the default output to BlackHole for the capture. The pending-restore record is
 * written first, so a run that is killed after the switch still reports what to restore;
 * if the write throws, the switch does not happen.
 */
export function switchToCapture(
    pending: PendingRestore,
    recordPath: string,
    switchOutput: (name: string) => string = setDefaultOutput
): string {
    writePendingRestore(recordPath, pending);
    return switchOutput(BLACKHOLE_DEVICE);
}

export type OutputSettlement = { restore: DeviceRestore; held: boolean };

/**
 * Puts the snapshot output back only when the app's whole tree was confirmed gone, or when
 * no launch was ever started (`stop` is null only then; see `stopLaunchedApp`). Otherwise
 * silence beats sound: the output stays on BlackHole and the run fails.
 */
export function settleOutput(
    snapshot: DeviceSnapshot,
    stop: TreeStop | null,
    restore: (snapshot: DeviceSnapshot) => DeviceRestore = restoreOutput,
    hold: () => DeviceRestore = holdOnBlackHole,
    log: (line: string) => void = consoleLine
): OutputSettlement {
    if (stop === null || stop.confirmed) {
        return { restore: restore(snapshot), held: false };
    }
    const held = attemptHold(hold);
    const survivors = `${stop.survivors.join(', ') || 'unknown'}${stop.error === null ? '' : `; ${stop.error}`}`;
    if (held.ok) {
        log(
            `APP PROCESSES NOT CONFIRMED DEAD (${survivors}): the default output is left on ${BLACKHOLE_DEVICE} (read back "${String(held.readBack)}"). Kill them. ${HELD_OUTPUT_ADVICE}`
        );
    } else {
        log(
            `APP PROCESSES NOT CONFIRMED DEAD (${survivors}) and the hold on ${BLACKHOLE_DEVICE} FAILED, read back "${String(held.readBack)}" (${held.error ?? 'mismatch'}): the default output may be audible. Mute it and kill the processes. ${HELD_OUTPUT_ADVICE}`
        );
    }
    // Held only when the output reads BlackHole; the record stays either way (see `clearAfterRestore`).
    return { restore: held, held: held.ok };
}

function attemptHold(hold: () => DeviceRestore): DeviceRestore {
    try {
        return hold();
    } catch (error) {
        return { ok: false, readBack: null, error: describeError(error) };
    }
}

/** `launchStarted` is set just before the launch, so a pid that was never learned counts as unconfirmed. */
export type EmergencyState = LaunchState & {
    snapshot: DeviceSnapshot;
    lock: HeldLock | null;
};

export type EmergencyOutcome = { reason: string; tree: TreeStop | null; settled: OutputSettlement };

export type EmergencyDependencies = {
    stopTree: (root: number, timeoutMs: number, known: KnownProcesses) => TreeStop;
    restore: (snapshot: DeviceSnapshot, log: (line: string) => void) => DeviceRestore;
    hold: () => DeviceRestore;
    exit: (code: number) => void;
    log: (line: string) => void;
    /** Runs synchronously after the output is settled and before the lock is released and the process exits. */
    onSettled: (outcome: EmergencyOutcome) => void;
};

/**
 * How long the resource guard lets a stopped command live before it SIGKILLs the whole tree:
 * the force-kill timer in `scripts/resourceGuard.ts`. Mirrored here, not imported, because the
 * runner must not depend on the guard; `listenEmergencyBudget.spec.ts` reads the guard's source
 * and fails when the two drift apart. A SIGKILL skips every cleanup, so the emergency path
 * must finish well inside this.
 */
export const GUARD_TERM_GRACE_MS = 5000;
/** The emergency stop of the app tree; the normal stop waits up to `TREE_STOP_TIMEOUT_MS`. */
export const EMERGENCY_TREE_STOP_MS = 1500;
/** Cap on each SwitchAudioSource call in the emergency path. */
export const EMERGENCY_SWITCH_TIMEOUT_MS = 1000;
/** A restore or a hold is one switch plus one read-back. */
export const EMERGENCY_SWITCH_CALLS = 2;

/**
 * The emergency log goes through `writeSync`: a pipe write from `console.error` is
 * asynchronous on macOS, and a line written just before `process.exit` can be lost.
 */
export function writeStderrSync(line: string, write: (fd: number, text: string) => unknown = writeSync): boolean {
    try {
        write(2, `${line}\n`);
        return true;
    } catch {
        // stderr is gone or full; nothing else can report this, so the caller only learns it failed.
        return false;
    }
}

/** Cap on the one `ps` listing the emergency tree stop makes; the normal stop allows `PS_TIMEOUT_MS`. */
export const EMERGENCY_PS_TIMEOUT_MS = 500;

/** The real tree dependencies with the process listing capped for the emergency path. */
export function emergencyTreeDependencies(
    spawn?: ListSpawn,
    overrides: Partial<Pick<TreeDependencies, 'now' | 'signal' | 'sleep'>> = {}
): TreeDependencies {
    return { ...treeDependencies(EMERGENCY_PS_TIMEOUT_MS, spawn), ...overrides };
}

/** The host calls the emergency defaults make; specs replace them so nothing real runs under Vitest. */
export type EmergencySeams = {
    spawn?: ListSpawn;
    /** The tree stop's clock and signal, so a spec observes the time cap without waiting or killing. */
    tree?: Partial<Pick<TreeDependencies, 'now' | 'signal' | 'sleep'>>;
    setOutput?: (name: string, timeoutMs?: number) => string;
    write?: (fd: number, text: string) => unknown;
};

/**
 * The emergency path's real wiring: the capped `ps` listing, the capped SwitchAudioSource
 * calls and the synchronous logger. A factory so specs can observe each cap through doubles.
 */
export function emergencyDefaults(seams: EmergencySeams = {}): EmergencyDependencies {
    const set = seams.setOutput;
    return {
        stopTree: (root, timeoutMs, known) =>
            stopAppTree(root, emergencyTreeDependencies(seams.spawn, seams.tree), timeoutMs, known),
        restore: (snapshot, log) => restoreOutput(snapshot, { log, timeoutMs: EMERGENCY_SWITCH_TIMEOUT_MS, set }),
        hold: () => holdOnBlackHole({ timeoutMs: EMERGENCY_SWITCH_TIMEOUT_MS, set }),
        exit: (code) => process.exit(code),
        log: (line) => writeStderrSync(line, seams.write),
        onSettled: () => undefined,
    };
}

const DEFAULT_EMERGENCY: EmergencyDependencies = emergencyDefaults();

function attempt(deps: EmergencyDependencies, what: string, run: () => void): void {
    try {
        run();
    } catch (error) {
        deps.log(`Emergency cleanup: ${what} failed: ${describeError(error)}`);
    }
}

/**
 * On SIGHUP, SIGINT, SIGTERM or an uncaught error the run must still stop the app it started,
 * restore the output and free the lock, inside `GUARD_TERM_GRACE_MS` (see the budget
 * constants). The cleanup runs once; a later signal is logged and ignored. Returns the
 * function that removes the handlers.
 */
export function installEmergencyHandlers(
    state: EmergencyState,
    overrides: Partial<EmergencyDependencies> = {}
): () => void {
    const deps: EmergencyDependencies = { ...DEFAULT_EMERGENCY, ...overrides };
    const progress = { started: false };
    const cleanup = (reason: string): void => {
        if (progress.started) {
            deps.log(`Emergency cleanup already running or done; ignoring ${reason}.`);
            return;
        }
        progress.started = true;
        deps.log(`Emergency cleanup (${reason}).`);
        const tree = stopLaunchedApp(state, (root, known) => deps.stopTree(root, EMERGENCY_TREE_STOP_MS, known));
        const settled = settleOutput(
            state.snapshot,
            tree,
            (snapshot) => deps.restore(snapshot, deps.log),
            deps.hold,
            deps.log
        );
        attempt(deps, 'recording the outcome', () => {
            deps.onSettled({ reason, tree, settled });
        });
        attempt(deps, 'releasing the lock', () => {
            state.lock?.release();
        });
        deps.exit(2);
    };
    const onInterrupt = (signal: NodeJS.Signals): void => cleanup(signal);
    const onError = (error: unknown): void => {
        deps.log(describeError(error));
        cleanup('uncaught error');
    };
    process.on('SIGHUP', onInterrupt);
    process.on('SIGINT', onInterrupt);
    process.on('SIGTERM', onInterrupt);
    process.on('uncaughtException', onError);
    process.on('unhandledRejection', onError);
    return () => {
        process.off('SIGHUP', onInterrupt);
        process.off('SIGINT', onInterrupt);
        process.off('SIGTERM', onInterrupt);
        process.off('uncaughtException', onError);
        process.off('unhandledRejection', onError);
    };
}
