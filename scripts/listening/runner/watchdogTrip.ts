import { BLACKHOLE_DEVICE, readDefaultDevice, type DeviceSnapshot } from './audioDevices';
import { restoreOutput, type DeviceRestore } from './deviceSession';
import { describeError } from './harnessError';

import type { RunRecord } from './runRecord';

export type TripDependencies = {
    /** SIGKILLs the launched app; throws when it is already gone. */
    kill: (pid: number) => void;
    restore: (snapshot: DeviceSnapshot) => DeviceRestore;
    readInput: () => string;
};

const DEFAULT_DEPENDENCIES: TripDependencies = {
    kill: (pid) => {
        process.kill(pid, 'SIGKILL');
    },
    restore: restoreOutput,
    readInput: () => readDefaultDevice('input'),
};

export type TripOptions = Partial<TripDependencies> & {
    record: RunRecord;
    snapshot: DeviceSnapshot;
    /** The pid of the launched app, read at trip time; null before launch and after quit. */
    appPid: () => number | null;
};

/**
 * The function the output watchdog calls when the default output leaves BlackHole. It runs
 * synchronously, in this order, so the speakers are silenced as fast as the host allows:
 * SIGKILL the app this run launched, put the default output back to the snapshot, read the
 * input back (the runner never changes it) and record all of it. Detection takes up to one
 * 250 ms poll; the kill is immediate and does not wait for the UI. The later restore in the
 * run's `finally` repeats the same idempotent call.
 */
export function createTripHandler(options: TripOptions): (observed: string) => void {
    const dependencies: TripDependencies = {
        kill: options.kill ?? DEFAULT_DEPENDENCIES.kill,
        restore: options.restore ?? DEFAULT_DEPENDENCIES.restore,
        readInput: options.readInput ?? DEFAULT_DEPENDENCIES.readInput,
    };
    return (observed) => {
        const pid = options.appPid();
        const kill: NonNullable<RunRecord['watchdog']>['kill'] = { pid, signalled: false, error: null };
        if (pid !== null) {
            try {
                dependencies.kill(pid);
                kill.signalled = true;
            } catch (error) {
                kill.error = describeError(error);
            }
        }
        const restore = dependencies.restore(options.snapshot);
        let inputReadBack: string | null = null;
        let inputError: string | null = null;
        try {
            inputReadBack = dependencies.readInput();
        } catch (error) {
            inputError = describeError(error);
        }
        const outcome = kill.signalled ? `the app (pid ${String(pid)}) was killed` : 'no app process was killed';
        options.record.watchdog = {
            trippedAt: new Date().toISOString(),
            observedOutput: observed,
            expectedOutput: BLACKHOLE_DEVICE,
            kill,
            restore,
            inputReadBack,
            inputError,
            message: `The default output changed to "${observed}" during playback; expected "${BLACKHOLE_DEVICE}". Detected within one 250 ms poll; ${outcome}, then the output was restored to "${options.snapshot.output}" (${restore.ok ? 'read back ok' : 'restore FAILED'}).`,
        };
    };
}
