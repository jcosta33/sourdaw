import { BLACKHOLE_DEVICE, setDefaultOutput, type DeviceSnapshot } from './audioDevices';
import {
    holdOnBlackHole,
    installEmergencyHandlers,
    restoreOutput,
    settleOutput,
    switchToCapture,
    writeStderrSync,
    type DeviceRestore,
    type EmergencyState,
} from './deviceSession';
import { recordEmergency } from './emergencyRecord';
import { describeError, HarnessError, RecoveryRefusal } from './harnessError';
import { prepareHost } from './hostPreparation';
import {
    clearAfterRestore,
    isSameOwner,
    readPendingRestore,
    writePendingRestore,
    type PendingRestore,
} from './pendingRestore';

import type { TreeStop } from './appProcessTree';
import type { HeldLock } from './lockFile';
import type { RunRecord } from './runRecord';

export type WiringInit = {
    record: RunRecord;
    runDir: string;
    scenarioId: string;
    /** The lane's `electron/out/main.js`, which finds the app's processes by command line. */
    appMarker: string;
    lock: HeldLock;
    /** Where the pending-restore record lives; a temp path in specs. */
    restorePath: string;
};

export type WiringDependencies = {
    prepare: (record: RunRecord, restorePath: string) => DeviceSnapshot;
    install: (state: EmergencyState, overrides: Parameters<typeof installEmergencyHandlers>[1]) => () => void;
    switchOutput: (name: string) => string;
    /** The settle's two outcomes: the real `settleOutput` chooses between them from the tree. */
    restore: (snapshot: DeviceSnapshot) => DeviceRestore;
    hold: () => DeviceRestore;
    log: (line: string) => void;
};

const DEFAULT_WIRING: WiringDependencies = {
    prepare: (record, restorePath) => prepareHost(record, { restorePath }),
    install: installEmergencyHandlers,
    switchOutput: setDefaultOutput,
    restore: (snapshot) => restoreOutput(snapshot),
    hold: () => holdOnBlackHole(),
    log: writeStderrSync,
};

export type LiveWiring = {
    emergency: EmergencyState;
    removeHandlers: () => void;
    /** Writes the pending-restore record, then switches the output to BlackHole; throws unless it reads back. */
    arm: () => void;
    /** The launch learned the app's pid: the emergency state and the record both follow it. */
    onAppPid: (pid: number) => void;
    /** Saves an unconfirmed stop's survivors in this run's record; call once the output is settled. Never throws. */
    saveSurvivors: (tree: TreeStop | null) => void;
    /** Settles the output, fills the run record, and retires the pending-restore record after a restore that read back ok. */
    settle: (tree: TreeStop | null) => void;
};

/** A refusal at recovery or preparation says whether the output is held, so the run reports it and the batch stops. */
function prepareOrRecordRefusal(deps: WiringDependencies, record: RunRecord, restorePath: string): DeviceSnapshot {
    try {
        return deps.prepare(record, restorePath);
    } catch (error) {
        if (error instanceof RecoveryRefusal) {
            record.outputHeld = error.outputHeld;
            record.refusedAtStart = true;
            record.refusedNoRecord = error.noRecord;
        }
        throw error;
    }
}

/**
 * The bookkeeping that keeps a killed or interrupted run recoverable (#8651): the pending-restore
 * record, the emergency handlers and what each settlement does to them. `runScenario` only calls
 * these, so specs drive the real wiring through injected doubles and temp paths.
 */
export function createLiveWiring(init: WiringInit, overrides: Partial<WiringDependencies> = {}): LiveWiring {
    const deps: WiringDependencies = { ...DEFAULT_WIRING, ...overrides };
    const snapshot = prepareOrRecordRefusal(deps, init.record, init.restorePath);
    const emergency: EmergencyState = {
        snapshot,
        appPid: null,
        launchStarted: false,
        known: new Map(),
        lock: init.lock,
    };
    const current: { pending: PendingRestore } = {
        pending: {
            runnerPid: process.pid,
            startedAt: init.record.startedAt,
            scenario: init.scenarioId,
            runDir: init.runDir,
            restoreTo: snapshot.output,
            inputAtStart: snapshot.input,
            appMarker: init.appMarker,
            appPid: null,
        },
    };
    /** After an unconfirmed stop, saves who may still be alive, so a later recovery refuses while one is. */
    const saveSurvivors = (tree: TreeStop | null): void => {
        if (tree === null || tree.confirmed || tree.survivors.length === 0) {
            return;
        }
        const survivors = tree.survivors.map((pid) => ({ pid, start: emergency.known.get(pid) }));
        current.pending = { ...current.pending, survivors };
        try {
            // The path is shared: only this run's record, or none (the output is held), may be written.
            const state = readPendingRestore(init.restorePath);
            if (
                state.kind === 'unreadable' ||
                (state.kind === 'pending' && !isSameOwner(state.pending, current.pending))
            ) {
                const found = state.kind === 'unreadable' ? 'not a valid record' : "another run's";
                deps.log(
                    `Left the pending-restore record ${init.restorePath} in place: it is ${found}, not this run's.`
                );
                return;
            }
            writePendingRestore(init.restorePath, current.pending);
        } catch (error) {
            deps.log(`Could not record the surviving processes in ${init.restorePath}: ${describeError(error)}`);
        }
    };
    const removeHandlers = deps.install(emergency, {
        onSettled: (outcome) => {
            saveSurvivors(outcome.tree);
            recordEmergency(init.record, init.runDir, init.restorePath, current.pending, outcome, deps.log);
        },
    });
    return {
        emergency,
        removeHandlers,
        arm: () => {
            // The record goes down first: a run killed after the switch must still say what to restore.
            const switched = switchToCapture(current.pending, init.restorePath, deps.switchOutput);
            if (switched !== BLACKHOLE_DEVICE) {
                throw new HarnessError(
                    `Could not switch the default output to ${BLACKHOLE_DEVICE}; it reads "${switched}".`
                );
            }
        },
        onAppPid: (pid) => {
            emergency.appPid = pid;
            current.pending = { ...current.pending, appPid: pid };
            // A failed update leaves appPid null in the record; recovery still finds the app by its marker.
            try {
                writePendingRestore(init.restorePath, current.pending);
            } catch (error) {
                deps.log(`Could not record the app pid in ${init.restorePath}: ${describeError(error)}`);
            }
        },
        saveSurvivors,
        settle: (tree) => {
            const settled = settleOutput(snapshot, tree, deps.restore, deps.hold, deps.log);
            saveSurvivors(tree);
            init.record.deviceRestore = settled.restore;
            init.record.outputHeld = settled.held;
            const clearFailure = clearAfterRestore(init.restorePath, settled, deps.log, current.pending);
            if (clearFailure !== null) {
                init.record.failure ??= clearFailure;
            }
        },
    };
}
