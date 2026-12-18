import { stopAppTree, stopLaunchedApp, type TreeStop } from './appProcessTree';
import { BLACKHOLE_DEVICE, readDefaultDevice, type DeviceSnapshot } from './audioDevices';
import { holdOnBlackHole, restoreOutput, settleOutput, type DeviceRestore } from './deviceSession';
import { describeError } from './harnessError';

import type { RunRecord } from './runRecord';

export type TripDependencies = {
    /** SIGKILLs the launched app's whole process tree and reports whether every member exited. */
    stopTree: (root: number) => TreeStop;
    restore: (snapshot: DeviceSnapshot) => DeviceRestore;
    /** Puts the default output on BlackHole when the tree could not be confirmed gone. */
    hold: () => DeviceRestore;
    readInput: () => string;
};

const DEFAULT_DEPENDENCIES: TripDependencies = {
    stopTree: (root) => stopAppTree(root),
    restore: restoreOutput,
    hold: holdOnBlackHole,
    readInput: () => readDefaultDevice('input'),
};

export type TripOptions = Partial<TripDependencies> & {
    record: RunRecord;
    snapshot: DeviceSnapshot;
    /** The pid of the launched app, read at trip time; null before launch and after quit. */
    appPid: () => number | null;
    /** Whether a launch has started, read at trip time; with no pid yet, the tree cannot be proved gone. */
    launchStarted?: () => boolean;
};

export function describeTreeStop(tree: TreeStop | null): string {
    if (tree === null) {
        return 'no app process was killed';
    }
    if (tree.root === null) {
        return `the app's processes were not confirmed gone (${tree.error ?? 'pid unknown'})`;
    }
    if (tree.confirmed) {
        return `the app tree (pid ${String(tree.root)}, ${String(tree.members.length)} process(es)) was killed and confirmed gone`;
    }
    const why = tree.error === null ? '' : ` (${tree.error})`;
    return `the app tree (pid ${String(tree.root)}) was killed but processes ${tree.survivors.join(', ') || 'unknown'} were not confirmed gone${why}`;
}

/**
 * The function the output watchdog calls when the default output leaves BlackHole. It runs
 * synchronously, in this order, so the speakers are silenced as fast as the host allows:
 * SIGKILL the app this run launched and every process it started, wait (bounded) until
 * none is alive, and only then put the default output back to the snapshot. When the tree
 * cannot be confirmed gone the output goes to BlackHole instead. Then the input is read
 * back (the runner never changes it) and all of it is recorded. The later settle in the
 * run's `finally` repeats the same stop, which is idempotent.
 */
export function createTripHandler(options: TripOptions): (observed: string) => void {
    const dependencies: TripDependencies = {
        stopTree: options.stopTree ?? DEFAULT_DEPENDENCIES.stopTree,
        restore: options.restore ?? DEFAULT_DEPENDENCIES.restore,
        hold: options.hold ?? DEFAULT_DEPENDENCIES.hold,
        readInput: options.readInput ?? DEFAULT_DEPENDENCIES.readInput,
    };
    return (observed) => {
        // The same stop as teardown: a started launch whose pid is unknown is unconfirmed, so the output is held.
        const tree = stopLaunchedApp(
            { appPid: options.appPid(), launchStarted: options.launchStarted?.() ?? false },
            dependencies.stopTree
        );
        const settled = settleOutput(options.snapshot, tree, dependencies.restore, dependencies.hold);
        let inputReadBack: string | null = null;
        let inputError: string | null = null;
        try {
            inputReadBack = dependencies.readInput();
        } catch (error) {
            inputError = describeError(error);
        }
        const target = settled.held ? `held on "${BLACKHOLE_DEVICE}"` : `restored to "${options.snapshot.output}"`;
        options.record.watchdog = {
            trippedAt: new Date().toISOString(),
            observedOutput: observed,
            expectedOutput: BLACKHOLE_DEVICE,
            tree,
            outputHeld: settled.held,
            restore: settled.restore,
            inputReadBack,
            inputError,
            message: `The default output changed to "${observed}" during the run; expected "${BLACKHOLE_DEVICE}". Detected within one 250 ms poll; ${describeTreeStop(tree)}, then the output was ${target} (${settled.restore.ok ? 'read back ok' : 'switch FAILED'}).`,
        };
    };
}
