import { stopLaunchedApp, type TreeStop } from './appProcessTree';
import { BLACKHOLE_DEVICE, setDefaultOutput, type DeviceSnapshot } from './audioDevices';
import { describeError } from './harnessError';

import type { HeldLock } from './lockFile';

export type DeviceRestore = { ok: boolean; readBack: string | null; error: string | null };

/** Puts the default output back and verifies the read-back. Never throws: it runs in cleanup paths. */
export function restoreOutput(snapshot: DeviceSnapshot): DeviceRestore {
    let result: DeviceRestore;
    try {
        const readBack = setDefaultOutput(snapshot.output);
        result = { ok: readBack === snapshot.output, readBack, error: null };
    } catch (error) {
        result = { ok: false, readBack: null, error: describeError(error) };
    }
    if (result.ok) {
        console.error(`Default output restored to "${snapshot.output}".`);
    } else {
        console.error(
            `DEFAULT OUTPUT RESTORE FAILED: wanted "${snapshot.output}", read back "${String(result.readBack)}" (${result.error ?? 'mismatch'}). Reset it by hand.`
        );
    }
    return result;
}

/** Switches the default output to BlackHole; used when the app's processes may still be alive. */
export function holdOnBlackHole(): DeviceRestore {
    try {
        const readBack = setDefaultOutput(BLACKHOLE_DEVICE);
        return { ok: readBack === BLACKHOLE_DEVICE, readBack, error: null };
    } catch (error) {
        return { ok: false, readBack: null, error: describeError(error) };
    }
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
    hold: () => DeviceRestore = holdOnBlackHole
): OutputSettlement {
    if (stop === null || stop.confirmed) {
        return { restore: restore(snapshot), held: false };
    }
    const held = hold();
    console.error(
        `APP PROCESSES NOT CONFIRMED DEAD (${stop.survivors.join(', ') || 'unknown'}${stop.error === null ? '' : `; ${stop.error}`}): the default output is left on ${BLACKHOLE_DEVICE} (read back "${String(held.readBack)}"). Kill them, then reset the output to "${snapshot.output}" by hand.`
    );
    return { restore: held, held: true };
}

export type EmergencyState = {
    snapshot: DeviceSnapshot;
    appPid: number | null;
    /** Set just before the launch starts, so a pid that was never learned counts as unconfirmed. */
    launchStarted: boolean;
    lock: HeldLock | null;
};

/**
 * On SIGINT, SIGTERM or an uncaught error the run must still stop the app it started,
 * restore the output and free the lock. Returns the function that removes the handlers.
 */
export function installEmergencyHandlers(state: EmergencyState): () => void {
    const cleanup = (reason: string): void => {
        console.error(`Emergency cleanup (${reason}).`);
        settleOutput(state.snapshot, stopLaunchedApp(state));
        state.lock?.release();
        process.exit(2);
    };
    const onInterrupt = (signal: NodeJS.Signals): void => cleanup(signal);
    const onError = (error: unknown): void => {
        console.error(error);
        cleanup('uncaught error');
    };
    process.on('SIGINT', onInterrupt);
    process.on('SIGTERM', onInterrupt);
    process.on('uncaughtException', onError);
    process.on('unhandledRejection', onError);
    return () => {
        process.off('SIGINT', onInterrupt);
        process.off('SIGTERM', onInterrupt);
        process.off('uncaughtException', onError);
        process.off('unhandledRejection', onError);
    };
}
