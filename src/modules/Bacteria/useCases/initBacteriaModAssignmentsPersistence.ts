import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { createUserAppActionRefusalEpisodes } from '#/modules/Command/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { valuesEqual } from '#/utils/structuralEquality';

import { type BacteriaModAssignment, type BacteriaSnapshot } from '../models/BacteriaPatch';
import { isSupportedBacteriaDeviceState } from '../models/SupportedBacteriaDeviceState';
import { type BacteriaState, bacteriaStore, loadBacteriaPatch } from '../stores/bacteriaStore';

import { pushBacteriaModAssignmentsToEngine } from './bacteriaParamBridge/pushBacteriaModAssignmentsToEngine';
import {
    type BacteriaFieldBaseline,
    bacteriaModBaselines,
    bacteriaSnapshotBaselines,
} from './bacteriaPendingFieldBaselines';
import { captureBacteriaDeviceIncarnation } from './captureBacteriaDeviceIncarnation';
import { commitBacteriaDeviceState } from './commitBacteriaDeviceState';
import { findProjectDeviceState } from './findProjectDeviceState';
import { isBacteriaModAssignmentsDocumented } from './isBacteriaModAssignmentsDocumented';
import { isBacteriaSnapshotsDocumented } from './isBacteriaSnapshotsDocumented';
import { isReliableBacteriaFieldBaseline } from './isReliableBacteriaFieldBaseline';

const MAX_CONCURRENT_STATE_RETRIES = 4;
const CONCURRENT_RETRY_QUIESCENCE_MS = 100;

function isDeviceInProject(deviceId: string): boolean {
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return false;
    }
    return tracks.some((track) => track.devices.some((device) => device.id === deviceId));
}

function clearTrailingRetryTimer(runtime: PersistenceRuntimeState, deviceId: string): void {
    const timer = runtime.trailingRetryTimers.get(deviceId);
    if (timer !== undefined) {
        clearTimeout(timer);
        runtime.trailingRetryTimers.delete(deviceId);
    }
}

type FieldEditInput<TValue> = {
    deviceId: string;
    current: TValue;
    committed: Map<string, TValue>;
    edited: Set<string>;
    isDocumented: (deviceId: string, value: TValue) => boolean;
    baselines: Map<string, BacteriaFieldBaseline<TValue>>;
};

function recordFieldEdit<TValue>(input: FieldEditInput<TValue>, previous: TValue): boolean {
    const { deviceId, current, edited, isDocumented, baselines } = input;
    if (isDocumented(deviceId, current)) {
        edited.delete(deviceId);
        baselines.delete(deviceId);
        return false;
    }
    if (!edited.has(deviceId)) {
        const authority = captureBacteriaDeviceIncarnation(deviceId);
        if (!authority || !isReliableBacteriaFieldBaseline(deviceId) || !isDocumented(deviceId, previous)) {
            return false;
        }
        baselines.set(deviceId, { value: previous, current, authority });
    }
    const baseline = baselines.get(deviceId);
    if (baseline) {
        baseline.current = current;
    }
    edited.add(deviceId);
    return true;
}

function syncFieldEditState<TValue>(input: FieldEditInput<TValue>): boolean {
    const { deviceId, current, committed, edited, isDocumented, baselines } = input;
    const previous = committed.get(deviceId);
    committed.set(deviceId, current);
    const priorBaseline = baselines.get(deviceId);
    if (priorBaseline && !priorBaseline.authority.isSameIncarnation()) {
        baselines.delete(deviceId);
        edited.delete(deviceId);
    }
    if (previous === undefined) {
        return false;
    }

    if (previous !== current) {
        return recordFieldEdit(input, previous);
    }
    if (edited.has(deviceId) && isDocumented(deviceId, current)) {
        edited.delete(deviceId);
        baselines.delete(deviceId);
    }
    return false;
}

type WriteFlags = { writeModAssignments: boolean; writeSnapshots: boolean };

type PersistenceRuntimeState = {
    root: ReturnType<typeof captureProjectRootIdentity>;
    committedTables: Map<string, BacteriaModAssignment[]>;
    committedSnapshots: Map<string, BacteriaSnapshot[]>;
    modBaselines: Map<string, BacteriaFieldBaseline<BacteriaModAssignment[]>>;
    snapshotBaselines: Map<string, BacteriaFieldBaseline<BacteriaSnapshot[]>>;
    editedModDevices: Set<string>;
    editedSnapshotDevices: Set<string>;
    inFlightDevices: Set<string>;
    pendingCommitDevices: Set<string>;
    trailingRetryTimers: Map<string, ReturnType<typeof setTimeout>>;
    isDisposed: () => boolean;
    scheduleCommit: (deviceId: string) => void;
    scheduleTrailingRetry: (deviceId: string) => void;
    episodes: ReturnType<typeof createUserAppActionRefusalEpisodes>;
};

type CommitStepContext = {
    lastStepRoot: ReturnType<typeof captureProjectRootIdentity>;
};

function resolveWriteFlags(
    deviceId: string,
    state: BacteriaState,
    editedModDevices: ReadonlySet<string>,
    editedSnapshotDevices: ReadonlySet<string>
): WriteFlags {
    return {
        writeModAssignments:
            editedModDevices.has(deviceId) && !isBacteriaModAssignmentsDocumented(deviceId, state.patch.modAssignments),
        writeSnapshots:
            editedSnapshotDevices.has(deviceId) && !isBacteriaSnapshotsDocumented(deviceId, state.patch.snapshots),
    };
}

function pruneAndResolveFlags(deviceId: string, state: BacteriaState, runtime: PersistenceRuntimeState): WriteFlags {
    const flags = resolveWriteFlags(deviceId, state, runtime.editedModDevices, runtime.editedSnapshotDevices);
    if (!flags.writeModAssignments) {
        runtime.editedModDevices.delete(deviceId);
        runtime.modBaselines.delete(deviceId);
    }
    if (!flags.writeSnapshots) {
        runtime.editedSnapshotDevices.delete(deviceId);
        runtime.snapshotBaselines.delete(deviceId);
    }
    return flags;
}

function clearCommittedDirtyFlags(input: {
    deviceId: string;
    flags: WriteFlags;
    committedModAssignments: BacteriaModAssignment[];
    committedSnapshots: BacteriaSnapshot[];
    runtime: PersistenceRuntimeState;
}): void {
    const { deviceId, flags, committedModAssignments, committedSnapshots, runtime } = input;
    const latest = bacteriaStore.value?.[deviceId];
    if (
        flags.writeModAssignments &&
        (!latest ||
            latest.patch.modAssignments === committedModAssignments ||
            isBacteriaModAssignmentsDocumented(deviceId, latest.patch.modAssignments))
    ) {
        runtime.editedModDevices.delete(deviceId);
        runtime.modBaselines.delete(deviceId);
    }
    if (
        flags.writeSnapshots &&
        (!latest ||
            latest.patch.snapshots === committedSnapshots ||
            isBacteriaSnapshotsDocumented(deviceId, latest.patch.snapshots))
    ) {
        runtime.editedSnapshotDevices.delete(deviceId);
        runtime.snapshotBaselines.delete(deviceId);
    }
}

function shouldContinueAfterCommit(deviceId: string, runtime: PersistenceRuntimeState): boolean {
    if (runtime.pendingCommitDevices.has(deviceId)) {
        return true;
    }
    const afterStore = bacteriaStore.value?.[deviceId];
    if (!afterStore) {
        return false;
    }
    const remaining = resolveWriteFlags(deviceId, afterStore, runtime.editedModDevices, runtime.editedSnapshotDevices);
    return remaining.writeModAssignments || remaining.writeSnapshots;
}

function resolveSkippedStep(input: {
    deviceId: string;
    runtime: PersistenceRuntimeState;
    beforeRoot: ReturnType<typeof captureProjectRootIdentity>;
    beforeDeviceState: ReturnType<typeof findProjectDeviceState>;
    concurrentRetries: number;
    trackChanged?: boolean;
}): { continueLoop: boolean; nextConcurrentRetries: number } {
    const { deviceId, runtime, beforeRoot, beforeDeviceState, concurrentRetries } = input;
    if (runtime.pendingCommitDevices.has(deviceId)) {
        return { continueLoop: true, nextConcurrentRetries: 0 };
    }
    if (captureProjectRootIdentity() !== beforeRoot) {
        return { continueLoop: false, nextConcurrentRetries: concurrentRetries };
    }
    const concurrentStateChanged =
        input.trackChanged === true || !valuesEqual(findProjectDeviceState(deviceId), beforeDeviceState);
    if (concurrentStateChanged && isDeviceInProject(deviceId) && concurrentRetries < MAX_CONCURRENT_STATE_RETRIES) {
        return { continueLoop: true, nextConcurrentRetries: concurrentRetries + 1 };
    }
    if (concurrentStateChanged && isDeviceInProject(deviceId)) {
        runtime.scheduleTrailingRetry(deviceId);
    }
    return { continueLoop: false, nextConcurrentRetries: concurrentRetries };
}

function resolveUnsupportedRestoration(deviceId: string, runtime: PersistenceRuntimeState, state: BacteriaState) {
    const modBaseline = runtime.modBaselines.get(deviceId);
    const snapshotBaseline = runtime.snapshotBaselines.get(deviceId);
    const restoreMod =
        runtime.editedModDevices.has(deviceId) &&
        modBaseline !== undefined &&
        modBaseline.authority.isSameIncarnation() &&
        runtime.committedTables.get(deviceId) === state.patch.modAssignments;
    const restoreSnapshots =
        runtime.editedSnapshotDevices.has(deviceId) &&
        snapshotBaseline !== undefined &&
        snapshotBaseline.authority.isSameIncarnation() &&
        runtime.committedSnapshots.get(deviceId) === state.patch.snapshots;
    return { modBaseline, snapshotBaseline, restoreMod, restoreSnapshots };
}

function publishUnsupportedRestoration(
    deviceId: string,
    runtime: PersistenceRuntimeState,
    state: BacteriaState,
    restoration: ReturnType<typeof resolveUnsupportedRestoration>
): void {
    const { modBaseline, snapshotBaseline, restoreMod, restoreSnapshots } = restoration;
    retireRestoredFields(deviceId, runtime, restoration);
    const patch = {
        ...state.patch,
        modAssignments: restoreMod && modBaseline ? modBaseline.value : state.patch.modAssignments,
        snapshots: restoreSnapshots && snapshotBaseline ? snapshotBaseline.value : state.patch.snapshots,
    };
    runtime.committedTables.set(deviceId, patch.modAssignments);
    runtime.committedSnapshots.set(deviceId, patch.snapshots);
    loadBacteriaPatch(deviceId, patch);
    if (restoreMod && bacteriaStore.value?.[deviceId]?.patch.modAssignments === patch.modAssignments) {
        pushBacteriaModAssignmentsToEngine(deviceId, patch.modAssignments);
    }
    notifyUser('This Bacteria device state version is unsupported. Pending changes were not saved.', 'warning');
}

function retireUnsupportedCommit(
    deviceId: string,
    runtime: PersistenceRuntimeState,
    root: ReturnType<typeof captureProjectRootIdentity>
): void {
    if (captureProjectRootIdentity() !== root || isSupportedBacteriaDeviceState(findProjectDeviceState(deviceId))) {
        return;
    }
    const state = bacteriaStore.value?.[deviceId];
    if (!state || !isDeviceInProject(deviceId)) {
        return;
    }
    const restoration = resolveUnsupportedRestoration(deviceId, runtime, state);
    if (restoration.restoreMod || restoration.restoreSnapshots) {
        publishUnsupportedRestoration(deviceId, runtime, state, restoration);
    }
}

function retireRestoredFields(
    deviceId: string,
    runtime: PersistenceRuntimeState,
    restoration: ReturnType<typeof resolveUnsupportedRestoration>
): void {
    const { restoreMod, restoreSnapshots } = restoration;
    if (restoreMod) {
        runtime.editedModDevices.delete(deviceId);
        runtime.modBaselines.delete(deviceId);
    }
    if (restoreSnapshots) {
        runtime.editedSnapshotDevices.delete(deviceId);
        runtime.snapshotBaselines.delete(deviceId);
    }
    if (!runtime.editedModDevices.has(deviceId) && !runtime.editedSnapshotDevices.has(deviceId)) {
        runtime.pendingCommitDevices.delete(deviceId);
        clearTrailingRetryTimer(runtime, deviceId);
        runtime.episodes.end(deviceId);
    }
}

function discardReplacedDeviceBaselines(deviceId: string, runtime: PersistenceRuntimeState): void {
    const mod = runtime.modBaselines.get(deviceId);
    const snapshots = runtime.snapshotBaselines.get(deviceId);
    if (mod && !mod.authority.isSameIncarnation()) {
        runtime.modBaselines.delete(deviceId);
        runtime.editedModDevices.delete(deviceId);
    }
    if (snapshots && !snapshots.authority.isSameIncarnation()) {
        runtime.snapshotBaselines.delete(deviceId);
        runtime.editedSnapshotDevices.delete(deviceId);
    }
    if (!runtime.editedModDevices.has(deviceId) && !runtime.editedSnapshotDevices.has(deviceId)) {
        runtime.pendingCommitDevices.delete(deviceId);
        clearTrailingRetryTimer(runtime, deviceId);
        runtime.episodes.end(deviceId);
    }
}

function reconcileCommittedStep(input: {
    deviceId: string;
    runtime: PersistenceRuntimeState;
    flags: WriteFlags;
    committedModAssignments: BacteriaModAssignment[];
    committedSnapshots: BacteriaSnapshot[];
    dispatchedModBaseline: BacteriaFieldBaseline<BacteriaModAssignment[]> | undefined;
    dispatchedSnapshotBaseline: BacteriaFieldBaseline<BacteriaSnapshot[]> | undefined;
}): void {
    const { deviceId, runtime, flags, committedModAssignments, committedSnapshots } = input;
    const modBaseline = runtime.modBaselines.get(deviceId);
    const snapshotBaseline = runtime.snapshotBaselines.get(deviceId);
    if (
        flags.writeModAssignments &&
        modBaseline &&
        modBaseline === input.dispatchedModBaseline &&
        runtime.editedModDevices.has(deviceId)
    ) {
        runtime.modBaselines.set(deviceId, { ...modBaseline, value: committedModAssignments });
    }
    if (
        flags.writeSnapshots &&
        snapshotBaseline &&
        snapshotBaseline === input.dispatchedSnapshotBaseline &&
        runtime.editedSnapshotDevices.has(deviceId)
    ) {
        runtime.snapshotBaselines.set(deviceId, { ...snapshotBaseline, value: committedSnapshots });
    }
    clearCommittedDirtyFlags({ deviceId, flags, committedModAssignments, committedSnapshots, runtime });
}

function captureDispatchOwnership(deviceId: string, flags: WriteFlags, runtime: PersistenceRuntimeState) {
    const mod = runtime.modBaselines.get(deviceId);
    const snapshots = runtime.snapshotBaselines.get(deviceId);
    return {
        mod,
        snapshots,
        isSameIncarnation: () =>
            (!flags.writeModAssignments || mod?.authority.isSameIncarnation() === true) &&
            (!flags.writeSnapshots || snapshots?.authority.isSameIncarnation() === true),
    };
}

async function runSingleDeviceCommitStep(
    deviceId: string,
    runtime: PersistenceRuntimeState,
    concurrentRetries: number,
    stepContext: CommitStepContext
): Promise<{ continueLoop: boolean; nextConcurrentRetries: number }> {
    runtime.pendingCommitDevices.delete(deviceId);
    const latest = bacteriaStore.value?.[deviceId];
    if (!latest) {
        return { continueLoop: false, nextConcurrentRetries: concurrentRetries };
    }
    const flags = pruneAndResolveFlags(deviceId, latest, runtime);
    if (!flags.writeModAssignments && !flags.writeSnapshots) {
        return { continueLoop: false, nextConcurrentRetries: concurrentRetries };
    }

    const beforeRoot = captureProjectRootIdentity();
    stepContext.lastStepRoot = beforeRoot;
    const beforeDeviceState = findProjectDeviceState(deviceId);
    const committedModAssignments = latest.patch.modAssignments;
    const committedSnapshots = latest.patch.snapshots;
    const ownership = captureDispatchOwnership(deviceId, flags, runtime);
    const outcome = await commitBacteriaDeviceState(deviceId, runtime.episodes, {
        ...flags,
        isSameIncarnation: ownership.isSameIncarnation,
    });
    if (runtime.isDisposed()) {
        return { continueLoop: false, nextConcurrentRetries: concurrentRetries };
    }
    if (captureProjectRootIdentity() !== beforeRoot) {
        return { continueLoop: false, nextConcurrentRetries: concurrentRetries };
    }
    discardReplacedDeviceBaselines(deviceId, runtime);

    if (outcome === 'committed') {
        reconcileCommittedStep({
            deviceId,
            runtime,
            flags,
            committedModAssignments,
            committedSnapshots,
            dispatchedModBaseline: ownership.mod,
            dispatchedSnapshotBaseline: ownership.snapshots,
        });
        return { continueLoop: shouldContinueAfterCommit(deviceId, runtime), nextConcurrentRetries: 0 };
    }

    if (outcome === 'refused') {
        retireUnsupportedCommit(deviceId, runtime, beforeRoot);
        if (!isSupportedBacteriaDeviceState(findProjectDeviceState(deviceId))) {
            return { continueLoop: false, nextConcurrentRetries: concurrentRetries };
        }
        if (runtime.pendingCommitDevices.has(deviceId)) {
            return { continueLoop: true, nextConcurrentRetries: 0 };
        }
        return { continueLoop: false, nextConcurrentRetries: concurrentRetries };
    }

    retireUnsupportedCommit(deviceId, runtime, beforeRoot);
    if (!isSupportedBacteriaDeviceState(findProjectDeviceState(deviceId))) {
        return { continueLoop: false, nextConcurrentRetries: concurrentRetries };
    }
    return resolveSkippedStep({
        deviceId,
        runtime,
        beforeRoot,
        beforeDeviceState,
        concurrentRetries,
        trackChanged: outcome === 'retry',
    });
}

async function runDeviceCommitQueue(deviceId: string, runtime: PersistenceRuntimeState): Promise<void> {
    runtime.inFlightDevices.add(deviceId);
    const stepContext: CommitStepContext = { lastStepRoot: captureProjectRootIdentity() };
    try {
        let concurrentRetries = 0;
        while (!runtime.isDisposed()) {
            const step = await runSingleDeviceCommitStep(deviceId, runtime, concurrentRetries, stepContext);
            concurrentRetries = step.nextConcurrentRetries;
            if (!step.continueLoop) {
                break;
            }
        }
    } catch (error) {
        if (!runtime.isDisposed()) {
            if (captureProjectRootIdentity() === stepContext.lastStepRoot) {
                discardReplacedDeviceBaselines(deviceId, runtime);
            }
            retireUnsupportedCommit(deviceId, runtime, stepContext.lastStepRoot);
            logger.error(new Error('Failed to persist Bacteria device state', { cause: error }));
            if (captureProjectRootIdentity() === stepContext.lastStepRoot) {
                const message = error instanceof Error ? error.message : 'Failed to save Bacteria device state.';
                notifyUser(message, 'error');
            }
        }
    } finally {
        runtime.inFlightDevices.delete(deviceId);
        if (!runtime.isDisposed() && runtime.pendingCommitDevices.has(deviceId)) {
            runtime.pendingCommitDevices.delete(deviceId);
            runtime.scheduleCommit(deviceId);
        } else {
            runtime.pendingCommitDevices.delete(deviceId);
        }
    }
}

function handleBacteriaStoreChange(
    instances: Record<string, BacteriaState> | null,
    runtime: PersistenceRuntimeState,
    scheduleCommit: (deviceId: string) => void
): void {
    if (runtime.isDisposed()) {
        return;
    }
    if (!instances) {
        runtime.committedTables.clear();
        runtime.committedSnapshots.clear();
        runtime.modBaselines.clear();
        runtime.snapshotBaselines.clear();
        runtime.editedModDevices.clear();
        runtime.editedSnapshotDevices.clear();
        runtime.pendingCommitDevices.clear();
        for (const deviceId of [...runtime.trailingRetryTimers.keys()]) {
            clearTrailingRetryTimer(runtime, deviceId);
        }
        runtime.episodes.endAll();
        return;
    }

    for (const [deviceId, state] of Object.entries(instances)) {
        const shouldWriteMod = syncFieldEditState({
            deviceId,
            current: state.patch.modAssignments,
            committed: runtime.committedTables,
            edited: runtime.editedModDevices,
            baselines: runtime.modBaselines,
            isDocumented: isBacteriaModAssignmentsDocumented,
        });
        const shouldWriteSnaps = syncFieldEditState({
            deviceId,
            current: state.patch.snapshots,
            committed: runtime.committedSnapshots,
            edited: runtime.editedSnapshotDevices,
            baselines: runtime.snapshotBaselines,
            isDocumented: isBacteriaSnapshotsDocumented,
        });

        if (shouldWriteMod || shouldWriteSnaps) {
            const flags = resolveWriteFlags(deviceId, state, runtime.editedModDevices, runtime.editedSnapshotDevices);
            if (flags.writeModAssignments || flags.writeSnapshots) {
                scheduleCommit(deviceId);
            }
        }
    }

    // Drop devices that are gone, so a device id reused by a later load is
    // treated as first sight again rather than compared against a stale state.
    for (const deviceId of runtime.committedTables.keys()) {
        if (!(deviceId in instances)) {
            runtime.committedTables.delete(deviceId);
            runtime.committedSnapshots.delete(deviceId);
            runtime.modBaselines.delete(deviceId);
            runtime.snapshotBaselines.delete(deviceId);
            runtime.editedModDevices.delete(deviceId);
            runtime.editedSnapshotDevices.delete(deviceId);
            runtime.pendingCommitDevices.delete(deviceId);
            clearTrailingRetryTimer(runtime, deviceId);
            runtime.episodes.end(deviceId);
        }
    }
}

function resetPersistenceForRoot(runtime: PersistenceRuntimeState): void {
    runtime.root = captureProjectRootIdentity();
    runtime.committedTables.clear();
    runtime.committedSnapshots.clear();
    runtime.modBaselines.clear();
    runtime.snapshotBaselines.clear();
    runtime.editedModDevices.clear();
    runtime.editedSnapshotDevices.clear();
    runtime.pendingCommitDevices.clear();
    runtime.episodes.endAll();
}

/**
 * Mirror every Bacteria modulation-routing and morph-snapshot edit into project truth.
 *
 * A snapshot capture updates the session store before this subscriber writes its chunk.
 * Adding and removing a route, and factory presets, write the table inside their project
 * action (while preserving existing `deviceState.data` keys); the session store is then
 * hydrated from the published chunk.
 *
 * Change is detected by **`modAssignments` and `snapshots` object identity**, not the
 * whole patch or state: `updateBacteriaMeters` rewrites `inputDb`/`outputDb`/`bandLevels`/`latency`
 * on every meter tick while keeping the same `patch`, `modAssignments`, and `snapshots`
 * references, so a coarser comparison would commit — and dirty the project — on every
 * meter frame.
 *
 * A device is recorded on first sight without committing: registration is a device's
 * first appearance, and the state it appears with is either the defaults, the state
 * just read back from the document by the load subscriber, or the state the panel's own
 * `hydrateBacteriaPatchFromProject` projected from `deviceState` on mount — none of the
 * three is an edit.
 *
 * Beyond that, a real identity change still skips the commit when the new value equals
 * what the document's current `deviceState` already decodes to. Re-hydrating values the
 * document already holds must not turn around and write, and dirty, the project it read from.
 */
export function initBacteriaModAssignmentsPersistence(): () => void {
    let disposed = false;
    function isDisposed(): boolean {
        return disposed;
    }

    const runtime: PersistenceRuntimeState = {
        root: captureProjectRootIdentity(),
        committedTables: new Map<string, BacteriaModAssignment[]>(),
        committedSnapshots: new Map<string, BacteriaSnapshot[]>(),
        modBaselines: bacteriaModBaselines,
        snapshotBaselines: bacteriaSnapshotBaselines,
        editedModDevices: new Set<string>(),
        editedSnapshotDevices: new Set<string>(),
        inFlightDevices: new Set<string>(),
        pendingCommitDevices: new Set<string>(),
        trailingRetryTimers: new Map<string, ReturnType<typeof setTimeout>>(),
        isDisposed,
        scheduleCommit: (deviceId) => scheduleCommit(deviceId),
        scheduleTrailingRetry: (deviceId) => scheduleTrailingRetry(deviceId),
        episodes: createUserAppActionRefusalEpisodes({
            onAdmitted: (deviceId) => {
                if (isDisposed()) {
                    return;
                }
                const state = bacteriaStore.value?.[deviceId];
                if (!state) {
                    return;
                }
                const flags = pruneAndResolveFlags(deviceId, state, runtime);
                if (flags.writeModAssignments || flags.writeSnapshots) {
                    scheduleCommit(deviceId);
                }
            },
        }),
    };

    function scheduleTrailingRetry(deviceId: string): void {
        if (isDisposed() || runtime.trailingRetryTimers.has(deviceId)) {
            return;
        }
        const timer = setTimeout(() => {
            runtime.trailingRetryTimers.delete(deviceId);
            if (isDisposed() || !isDeviceInProject(deviceId)) {
                return;
            }
            if (!runtime.editedModDevices.has(deviceId) && !runtime.editedSnapshotDevices.has(deviceId)) {
                return;
            }
            scheduleCommit(deviceId);
        }, CONCURRENT_RETRY_QUIESCENCE_MS);
        runtime.trailingRetryTimers.set(deviceId, timer);
    }

    function scheduleCommit(deviceId: string): void {
        if (isDisposed()) {
            return;
        }
        clearTrailingRetryTimer(runtime, deviceId);
        if (runtime.inFlightDevices.has(deviceId)) {
            runtime.pendingCommitDevices.add(deviceId);
            return;
        }
        void runDeviceCommitQueue(deviceId, runtime);
    }

    seedInitialInstances(runtime);

    const stopStore = bacteriaStore.subscribe((instances) => {
        const root = captureProjectRootIdentity();
        if (runtime.root !== root) {
            resetPersistenceForRoot(runtime);
        }
        handleBacteriaStoreChange(instances, runtime, scheduleCommit);
    });

    return () => {
        disposed = true;
        disposePersistence(runtime);
        stopStore();
    };
}

function seedInitialInstances(runtime: PersistenceRuntimeState): void {
    const initialInstances = bacteriaStore.value;
    if (!initialInstances) {
        return;
    }
    for (const [deviceId, state] of Object.entries(initialInstances)) {
        runtime.committedTables.set(deviceId, state.patch.modAssignments);
        runtime.committedSnapshots.set(deviceId, state.patch.snapshots);
    }
}

function disposePersistence(runtime: PersistenceRuntimeState): void {
    runtime.pendingCommitDevices.clear();
    runtime.modBaselines.clear();
    runtime.snapshotBaselines.clear();
    for (const deviceId of [...runtime.trailingRetryTimers.keys()]) {
        clearTrailingRetryTimer(runtime, deviceId);
    }
    runtime.episodes.endAll();
}
