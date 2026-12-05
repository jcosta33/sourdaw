import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { rearmInputMonitoring } from '#/modules/Arrangement/useCases';
import { forgetProjectLatchedPedals, resetAudioGraph } from '#/modules/AudioEngine/useCases';
import { startCrdtAutoSave } from '#/modules/CrdtDocument/useCases';
import { settleProjectSwitchPluginTeardown, unloadPluginsBeforeProjectSwitch } from '#/modules/PluginHost/useCases';
import { ensureTrackStrips, stopPlayback } from '#/modules/Transport/useCases';

import { projectStore } from '../../../stores/projectStore';
import { reportProjectLoadFailure } from '../../reportProjectLoadFailure';
import { type PreparedProjectDirectoryRead } from '../projectDirectoryRead';

import { setAutoSaveHandle } from './autoSaveHandle';
import { markOutgoingProjectDirtyAfterAbort } from './markOutgoingProjectDirtyAfterAbort';
import {
    replaceCrdtProjectWithTransportStopped,
    type OutgoingProjectDisposition,
    type ReplacedProject,
} from './replaceCrdtProjectWithTransportStopped';
import { projectLoadEpoch } from './runProjectLoadTransaction';
import { stopActiveAutoSave } from './stopActiveAutoSave';

export type DirectorySwitchOutcome =
    { status: 'aborted' } | { status: 'replaced'; replaced: ReplacedProject; loadingSetByThisLoad: boolean };

type SwitchDirectoryInput = {
    directory: PreparedProjectDirectoryRead;
    explicit: boolean;
    outgoingProject: OutgoingProjectDisposition | undefined;
    isCurrent: () => boolean;
};

type TransientProjectFlags = { initialized: boolean; loading: boolean };

type SwitchState = {
    previousPersistenceStopped: boolean;
    graphTeardownStarted: boolean;
    authorityReplaced: boolean;
    loadingSetByThisLoad: boolean;
    previousTransientState: TransientProjectFlags | null;
};

function restorePreviousAudioGraph(): void {
    let stripsRestored = false;
    try {
        stripsRestored = ensureTrackStrips().status === 'ready';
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

function restorePreSwitchState(state: SwitchState, explicit: boolean, isCurrent: () => boolean): void {
    if (isCurrent() && state.previousTransientState) {
        const project = projectStore.value;
        if (project) {
            projectStore.set({ ...project, ...state.previousTransientState });
            markOutgoingProjectDirtyAfterAbort();
        }
    }
    if (explicit && state.graphTeardownStarted) {
        restorePreviousAudioGraph();
    }
    if (state.previousPersistenceStopped) {
        restartPreviousProjectPersistence();
    }
}

async function teardownBeforeDirectorySwitch(
    explicit: boolean,
    isCurrent: () => boolean,
    onGraphTeardownStarted: () => void
): Promise<boolean> {
    if (explicit) {
        await stopPlayback();
        if (!isCurrent()) {
            return false;
        }
    }
    onGraphTeardownStarted();
    resetAudioGraph();
    if (explicit) {
        await unloadPluginsBeforeProjectSwitch();
        if (!isCurrent()) {
            return false;
        }
    }
    return true;
}

function claimLoadingTransition(state: SwitchState): void {
    // Publish the transition while the outgoing arrangement still owns the
    // current offsets, so working-view persistence can flush before the
    // authority switch resets root projections.
    const outgoingProjectState = projectStore.value;
    if (!outgoingProjectState || outgoingProjectState.loading) {
        return;
    }
    state.previousTransientState = {
        initialized: outgoingProjectState.initialized,
        loading: outgoingProjectState.loading,
    };
    projectStore.set({ ...outgoingProjectState, loading: true });
    state.loadingSetByThisLoad = true;
}

function handleDirectorySwitchError(
    error: unknown,
    state: SwitchState,
    { directory, explicit, isCurrent }: Pick<SwitchDirectoryInput, 'directory' | 'explicit' | 'isCurrent'>
): DirectorySwitchOutcome {
    if (state.authorityReplaced) {
        if (!isCurrent()) {
            return { status: 'aborted' };
        }
        reportProjectLoadFailure({
            message: 'Your previous session was closed to open this project, and the project failed to open.',
            projectName: directory.projectName,
        });
        logger.error(
            new Error('[loadProject] CRDT directory replacement failed after authority switch', { cause: error })
        );
        throw error;
    }
    restorePreSwitchState(state, explicit, isCurrent);
    if (!isCurrent()) {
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
    isCurrent,
}: SwitchDirectoryInput): Promise<DirectorySwitchOutcome> {
    const releaseRuntimeTransition = await projectLoadEpoch.acquireRuntimeTransition();
    const state: SwitchState = {
        previousPersistenceStopped: false,
        graphTeardownStarted: false,
        authorityReplaced: false,
        loadingSetByThisLoad: false,
        previousTransientState: null,
    };

    try {
        stopActiveAutoSave();
        state.previousPersistenceStopped = explicit;
        const tornDown = await teardownBeforeDirectorySwitch(explicit, isCurrent, () => {
            state.graphTeardownStarted = true;
        });
        if (!tornDown) {
            restorePreSwitchState(state, explicit, isCurrent);
            return { status: 'aborted' };
        }
        claimLoadingTransition(state);
        const reset = await replaceCrdtProjectWithTransportStopped({
            replaceProject: (onAuthorityReplaced, isQuietAtSwitch) =>
                directory.commitDocument({ onAuthorityReplaced, isQuietAtSwitch }),
            onAuthorityReplaced: () => {
                state.authorityReplaced = true;
            },
            shouldContinue: isCurrent,
            outgoingProject: explicit ? (outgoingProject ?? 'save-closed-takes') : 'discard',
        });
        if (reset.status === 'refused') {
            restorePreSwitchState(state, explicit, isCurrent);
            if (reset.reason === 'superseded' || !isCurrent()) {
                return { status: 'aborted' };
            }
            throw new Error(`[loadProject] Project directory replacement refused (${reset.reason})`);
        }
        forgetProjectLatchedPedals();
        return { status: 'replaced', replaced: reset, loadingSetByThisLoad: state.loadingSetByThisLoad };
    } catch (error) {
        return handleDirectorySwitchError(error, state, { directory, explicit, isCurrent });
    } finally {
        releaseRuntimeTransition();
    }
}
