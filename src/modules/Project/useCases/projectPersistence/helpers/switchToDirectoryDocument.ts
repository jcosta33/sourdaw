import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { rearmInputMonitoring } from '#/modules/Arrangement/useCases';
import { forgetProjectLatchedPedals, resetAudioGraph } from '#/modules/AudioEngine/useCases';
import { captureProjectIdentity, startCrdtAutoSave } from '#/modules/CrdtDocument/useCases';
import { settleProjectSwitchPluginTeardown, unloadPluginsBeforeProjectSwitch } from '#/modules/PluginHost/useCases';
import { ensureTrackStrips, stopPlayback } from '#/modules/Transport/useCases';

import { type ProjectLoadFailureState } from '../../../stores/projectLoadFailureStore';
import { projectStore, type ProjectStoreState } from '../../../stores/projectStore';
import { reportProjectLoadFailure } from '../../reportProjectLoadFailure';
import { type PreparedProjectDirectoryRead } from '../projectDirectoryRead';

import { setAutoSaveHandle } from './autoSaveHandle';
import { markOutgoingProjectDirtyAfterAbort } from './markOutgoingProjectDirtyAfterAbort';
import {
    replaceCrdtProjectWithTransportStopped,
    type OutgoingProjectDisposition,
    type ReplacedProject,
} from './replaceCrdtProjectWithTransportStopped';
import { retainedProjectTransition } from './retainedProjectTransition';
import { projectLoadEpoch, type ProjectLoadTransaction } from './runProjectLoadTransaction';
import { stopActiveAutoSave } from './stopActiveAutoSave';

export type DirectorySwitchOutcome =
    | { status: 'aborted' }
    | { status: 'declined' }
    | { status: 'replaced'; replaced: ReplacedProject; loadingSetByThisLoad: boolean };

type SwitchDirectoryInput = {
    directory: PreparedProjectDirectoryRead;
    explicit: boolean;
    outgoingProject: OutgoingProjectDisposition | undefined;
    canProceedBeforeSwitch: () => boolean;
    isTransactionCurrent: () => boolean;
    transaction: ProjectLoadTransaction;
};

type TransientProjectFlags = { initialized: boolean; loading: boolean };

type SwitchState = {
    outgoingProjectIdentity: string;
    previousPersistenceStopped: boolean;
    graphTeardownStarted: boolean;
    authorityReplaced: boolean;
    loadingSetByThisLoad: boolean;
    restored: boolean;
    replaced: ReplacedProject | null;
    previousTransientState: TransientProjectFlags | null;
    claimedProjectState: ProjectStoreState | null;
};

function restorePreviousAudioGraph(): void {
    let stripsRestored = false;
    try {
        stripsRestored =
            retainedProjectTransition.runWithoutOutgoingEditTracking(() => ensureTrackStrips()).status === 'ready';
    } catch (error) {
        logger.error(new Error('[loadProject] Previous audio graph restoration failed', { cause: error }));
    }
    if (stripsRestored) {
        void rearmInputMonitoring(trackStore.value?.tracks ?? []);
    }
    settleProjectSwitchPluginTeardown('refused');
}

function restartPreviousProjectPersistence(): void {
    try {
        setAutoSaveHandle(startCrdtAutoSave());
    } catch (restartError) {
        logger.error(
            new Error('[loadProject] Previous CRDT durability lifecycle restart failed', { cause: restartError })
        );
    }
}

function shouldRestoreTransientState(
    {
        previousTransientState,
        claimedProjectState,
    }: Pick<SwitchState, 'previousTransientState' | 'claimedProjectState'>,
    project: ProjectStoreState,
    canRestoreAsOwner: boolean
): boolean {
    if (canRestoreAsOwner || project === claimedProjectState) {
        return true;
    }
    // `settleClosedTakes()` can call `saveProject()`, writing a fresh
    // `ProjectStoreState` with `loading: true, initialized: true`. A
    // superseding `newProject` / `replaceProjectData` claims
    // `initialized: false`, so requiring both flags restores `loading: false`
    // without clobbering the successor.
    return Boolean(previousTransientState?.initialized) && project.loading && project.initialized;
}

function restoreRetainedStateIfOwned(state: SwitchState, current: boolean, transaction: ProjectLoadTransaction): void {
    if (!retainedProjectTransition.isOwner(transaction)) {
        return;
    }
    const canRestoreAsOwner = current || transaction.canActivate();
    if (state.previousTransientState) {
        const project = projectStore.value;
        if (!project || !shouldRestoreTransientState(state, project, canRestoreAsOwner)) {
            return;
        }
    } else if (!canRestoreAsOwner) {
        return;
    }
    if (retainedProjectTransition.restoreAfterAbort(transaction)) {
        markOutgoingProjectDirtyAfterAbort();
    }
}

/**
 * Restore outgoing runtime state torn down while holding `runtimeTransition`.
 * Restores transient `projectStore` flags, audio graph, and autosave only
 * while this load owns the transaction or the outgoing document identity is
 * still live, and without clobbering a superseding transition's
 * `{ loading: true, initialized: false }` flags.
 */
function restorePreSwitchState(
    state: SwitchState,
    explicit: boolean,
    isTransactionCurrent: () => boolean,
    transaction: ProjectLoadTransaction
): void {
    if (state.restored) {
        return;
    }
    state.restored = true;
    const current = isTransactionCurrent();
    if (!current && captureProjectIdentity() !== state.outgoingProjectIdentity) {
        return;
    }
    if (explicit && state.graphTeardownStarted) {
        restorePreviousAudioGraph();
    }
    restoreRetainedStateIfOwned(state, current, transaction);
    if (state.previousPersistenceStopped) {
        restartPreviousProjectPersistence();
    }
}

async function settleAbandonedDirectoryReset(replaced: ReplacedProject | null): Promise<void> {
    if (replaced === null) {
        return;
    }
    try {
        const outcome = await replaced.finalize();
        if (outcome !== 'finalized') {
            logger.error(new Error(`[loadProject] Abandoned directory reset did not finalize (${outcome})`));
        }
    } catch (finalizeError) {
        logger.error(
            new Error('[loadProject] Abandoned directory reset finalization failed', { cause: finalizeError })
        );
    }
}

async function teardownBeforeDirectorySwitch(
    explicit: boolean,
    canProceedBeforeSwitch: () => boolean,
    onGraphTeardownStarted: () => void
): Promise<boolean> {
    if (explicit) {
        await stopPlayback();
        if (!canProceedBeforeSwitch()) {
            return false;
        }
    }
    onGraphTeardownStarted();
    retainedProjectTransition.runWithoutOutgoingEditTracking(resetAudioGraph);
    if (explicit) {
        await unloadPluginsBeforeProjectSwitch();
        if (!canProceedBeforeSwitch()) {
            return false;
        }
    }
    return true;
}

function claimLoadingTransition(state: SwitchState, transaction: ProjectLoadTransaction): void {
    // Publish the transition while the outgoing arrangement still owns the
    // current offsets, so working-view persistence can flush before the
    // authority switch resets root projections.
    const outgoingProjectState = projectStore.value;
    if (!outgoingProjectState || (outgoingProjectState.loading && !retainedProjectTransition.hasActiveClaim())) {
        return;
    }
    state.previousTransientState = retainedProjectTransition.claimLoading(
        outgoingProjectState,
        { loading: true },
        transaction
    );
    state.claimedProjectState = projectStore.value;
    state.loadingSetByThisLoad = true;
}

async function handleDirectorySwitchError(
    error: unknown,
    state: SwitchState,
    {
        directory,
        explicit,
        canProceedBeforeSwitch,
        isTransactionCurrent,
        transaction,
    }: Pick<
        SwitchDirectoryInput,
        'directory' | 'explicit' | 'canProceedBeforeSwitch' | 'isTransactionCurrent' | 'transaction'
    >
): Promise<DirectorySwitchOutcome> {
    if (state.authorityReplaced) {
        await settleAbandonedDirectoryReset(state.replaced);
        if (!isTransactionCurrent()) {
            return { status: 'aborted' };
        }
        const failure: ProjectLoadFailureState = {
            message: 'Your previous session was closed to open this project, and the project failed to open.',
            projectName: directory.projectName,
        };
        if (directory.projectId) {
            failure.projectId = directory.projectId;
        }
        reportProjectLoadFailure(failure);
        logger.error(
            new Error('[loadProject] CRDT directory replacement failed after authority switch', { cause: error })
        );
        throw error;
    }
    restorePreSwitchState(state, explicit, isTransactionCurrent, transaction);
    if (!canProceedBeforeSwitch()) {
        return { status: 'aborted' };
    }
    logger.error(new Error('[loadProject] CRDT load failed; preserving persisted project', { cause: error }));
    throw error;
}

/**
 * Quiesce the outgoing project, tear down its runtime graph and external
 * plugins, and commit the incoming project directory's CRDT replacement.
 */
export async function switchToDirectoryDocument({
    directory,
    explicit,
    outgoingProject,
    canProceedBeforeSwitch,
    isTransactionCurrent,
    transaction,
}: SwitchDirectoryInput): Promise<DirectorySwitchOutcome> {
    const releaseRuntimeTransition = await projectLoadEpoch.acquireRuntimeTransition();
    const state: SwitchState = {
        outgoingProjectIdentity: captureProjectIdentity(),
        previousPersistenceStopped: false,
        graphTeardownStarted: false,
        authorityReplaced: false,
        loadingSetByThisLoad: false,
        restored: false,
        replaced: null,
        previousTransientState: null,
        claimedProjectState: null,
    };

    try {
        if (!canProceedBeforeSwitch()) {
            restorePreSwitchState(state, explicit, isTransactionCurrent, transaction);
            return { status: 'aborted' };
        }
        stopActiveAutoSave();
        state.previousPersistenceStopped = explicit;
        const tornDown = await teardownBeforeDirectorySwitch(explicit, canProceedBeforeSwitch, () => {
            state.graphTeardownStarted = true;
        });
        if (!tornDown) {
            restorePreSwitchState(state, explicit, isTransactionCurrent, transaction);
            return { status: 'aborted' };
        }
        claimLoadingTransition(state, transaction);
        const reset = await replaceCrdtProjectWithTransportStopped({
            replaceProject: (onAuthorityReplaced, isQuietAtSwitch) =>
                directory.commitDocument({ onAuthorityReplaced, isQuietAtSwitch }),
            onAuthorityReplaced: () => {
                state.authorityReplaced = true;
            },
            shouldContinue: canProceedBeforeSwitch,
            outgoingProject: explicit ? (outgoingProject ?? 'save-closed-takes') : 'discard',
            branchLoss: explicit ? 'confirm' : 'reload-open-project',
        });
        if (reset.status === 'refused') {
            if (reset.reason === 'declined') {
                restorePreSwitchState(state, explicit, isTransactionCurrent, transaction);
                return { status: 'declined' };
            }
            if (reset.reason === 'superseded' || !canProceedBeforeSwitch()) {
                restorePreSwitchState(state, explicit, isTransactionCurrent, transaction);
                return { status: 'aborted' };
            }
            throw new Error(`[loadProject] Project directory replacement refused (${reset.reason})`);
        }
        state.replaced = reset;
        forgetProjectLatchedPedals();
        return { status: 'replaced', replaced: reset, loadingSetByThisLoad: state.loadingSetByThisLoad };
    } catch (error) {
        return await handleDirectorySwitchError(error, state, {
            directory,
            explicit,
            canProceedBeforeSwitch,
            isTransactionCurrent,
            transaction,
        });
    } finally {
        releaseRuntimeTransition();
    }
}
