import { stopAppTree, stopLaunchedApp, type KnownProcesses, type LaunchState, type TreeStop } from './appProcessTree';
import { BLACKHOLE_DEVICE, readDefaultDevice, type DeviceSnapshot } from './audioDevices';
import { holdOnBlackHole, restoreOutput, settleOutput, type DeviceRestore } from './deviceSession';
import { describeError } from './harnessError';

import type { RunRecord } from './runRecord';

export type TripDependencies = {
    /** SIGKILLs the launched app's whole process tree and reports whether every member exited. */
    stopTree: (root: number, known: KnownProcesses) => TreeStop;
    restore: (snapshot: DeviceSnapshot) => DeviceRestore;
    /** Puts the default output on BlackHole when the tree could not be confirmed gone. */
    hold: () => DeviceRestore;
    readInput: () => string;
};

const DEFAULT_DEPENDENCIES: TripDependencies = {
    stopTree: (root, known) => stopAppTree(root, undefined, undefined, known),
    restore: restoreOutput,
    hold: holdOnBlackHole,
    readInput: () => readDefaultDevice('input'),
};

export type TripOptions = Partial<TripDependencies> & {
    record: RunRecord;
    snapshot: DeviceSnapshot;
    /** The run's own launch state, read at trip time, so the trip and the later stops share what they saw. */
    state: LaunchState;
    /** Records an unconfirmed stop's survivors, so they are known even if the runner dies before its next stop. */
    saveSurvivors: (tree: TreeStop | null) => void;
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
 * run's `finally` stops again, still counting every process this stop saw.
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
        const tree = stopLaunchedApp(options.state, dependencies.stopTree);
        const settled = settleOutput(options.snapshot, tree, dependencies.restore, dependencies.hold);
        options.saveSurvivors(tree);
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
