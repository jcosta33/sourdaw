import { stopLaunchedApp, type KnownProcesses, type TreeStop } from './appProcessTree';
import { describeError } from './harnessError';

import type { LiveWiring } from './liveSessionWiring';
import type { OutputWatch } from './outputGuard';
import type { RunRecord } from './runRecord';

/** What the driver of the app calls at the two points the wiring must hear about. */
export type LaunchHooks = {
    /** Just before the launch starts, so a pid that is never learned counts as unconfirmed. */
    beforeLaunch: () => void;
    /** The launch learned the app's pid. */
    onAppPid: (pid: number) => void;
};

/**
 * The order the launch must follow: the wiring hears that a launch started before the app can
 * spawn, and the launcher reports the learned pid through the wiring's callback.
 */
export function launchInOrder<App>(
    hooks: LaunchHooks,
    launch: (onAppPid: (pid: number) => void) => Promise<App>
): Promise<App> {
    hooks.beforeLaunch();
    return launch(hooks.onAppPid);
}

/** The Playwright-bound parts of a live run; doubles in specs. */
export type LiveRunParts = {
    wiring: LiveWiring;
    record: Pick<RunRecord, 'appTree' | 'failure' | 'outputHeld'>;
    armWatch: () => OutputWatch;
    drive: (watch: OutputWatch, hooks: LaunchHooks) => Promise<void>;
    /** Quits the app when it got as far as a window; a no-op when it did not. */
    quit: () => Promise<void>;
    /** The tree stop; the real `stopAppTree` unless a spec supplies one. */
    stopTree?: (root: number, known: KnownProcesses) => TreeStop;
};

export type LiveRun = {
    /** Puts the default output on BlackHole and starts the output watch; runs before the app is launched. */
    armWatch: () => OutputWatch;
    /** Launches the app and runs the scenario with the watch armed. */
    drive: (watch: OutputWatch) => Promise<void>;
    /** Quits the app and stops its whole process tree; null when no launch was started. */
    stopApp: () => Promise<TreeStop | null>;
    /** Restores the default output, or holds it on BlackHole when the tree was not confirmed gone. */
    settle: (tree: TreeStop | null) => void;
};

/**
 * Quits the app when it got as far as a window, then stops its whole process tree, which
 * also covers a launch that failed after the process was spawned. A started launch whose
 * pid was never learned yields an unconfirmed stop, so the output is held on BlackHole.
 * The pid is kept in the emergency state until the tree is confirmed gone.
 */
async function finishApp(parts: LiveRunParts): Promise<void> {
    try {
        await parts.quit();
    } catch (error) {
        parts.record.failure ??= `Quitting the app failed: ${describeError(error)}`;
    }
    const { emergency } = parts.wiring;
    parts.record.appTree = stopLaunchedApp(emergency, parts.stopTree);
    if (parts.record.appTree?.confirmed === true) {
        emergency.appPid = null;
        emergency.launchStarted = false;
    }
}

/**
 * The glue between a live run and its wiring: the launch hooks feed the emergency state and the
 * pending-restore record, the stop returns the very tree that the settle receives.
 */
export function assembleLiveRun(parts: LiveRunParts): LiveRun {
    const { wiring } = parts;
    // Held until the settle proves otherwise: a throw while stopping the app leaves the output on BlackHole.
    parts.record.outputHeld = true;
    return {
        armWatch: parts.armWatch,
        drive: (watch) =>
            parts.drive(watch, {
                beforeLaunch: () => {
                    wiring.emergency.launchStarted = true;
                },
                onAppPid: (pid) => {
                    wiring.onAppPid(pid);
                },
            }),
        stopApp: async () => {
            await finishApp(parts);
            return parts.record.appTree;
        },
        settle: (tree) => {
            wiring.settle(tree);
        },
    };
}
