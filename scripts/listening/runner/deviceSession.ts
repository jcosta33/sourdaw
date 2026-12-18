import { setDefaultOutput, type DeviceSnapshot } from './audioDevices';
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
        result = { ok: false, readBack: null, error: error instanceof Error ? error.message : String(error) };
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

export type EmergencyState = {
    snapshot: DeviceSnapshot;
    appPid: number | null;
    lock: HeldLock | null;
};

/**
 * On SIGINT, SIGTERM or an uncaught error the run must still stop the app it started,
 * restore the output and free the lock. Returns the function that removes the handlers.
 */
export function installEmergencyHandlers(state: EmergencyState): () => void {
    const cleanup = (reason: string): void => {
        console.error(`Emergency cleanup (${reason}).`);
        if (state.appPid !== null) {
            try {
                process.kill(state.appPid, 'SIGKILL');
            } catch (error) {
                console.error(`The app already exited: ${describeError(error)}`);
            }
        }
        restoreOutput(state.snapshot);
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
