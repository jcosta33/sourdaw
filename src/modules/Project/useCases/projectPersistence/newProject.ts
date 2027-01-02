import { logger } from '#/infra/logger/appLogger';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { addTrack, projectTrackToLiveStrip, rearmInputMonitoring } from '#/modules/Arrangement/useCases';
import {
    clearRuntimeCachedAudioBuffers,
    ensureAudioEngineInitialized,
    forgetProjectLatchedPedals,
    resetAudioGraph,
} from '#/modules/AudioEngine/useCases';
import { clearUndoHistory, reconcileSessionUndoForProject } from '#/modules/Command/useCases';
import {
    captureDurableDocumentWitness,
    captureProjectRootIdentity,
    compactProject,
    projectActionHistoryToStore,
    startCrdtAutoSave,
} from '#/modules/CrdtDocument/useCases';
import { settleProjectSwitchPluginTeardown, unloadPluginsBeforeProjectSwitch } from '#/modules/PluginHost/useCases';
import { ensureTrackStrips, stopPlayback } from '#/modules/Transport/useCases';

import { removeProjectJson } from '../../repositories/project/removeProjectJson';
import { arrangementStore, defaultArrangementStoreState } from '../../stores/arrangementStore';
import { projectLoadFailureStore } from '../../stores/projectLoadFailureStore';
import { projectStore, type ProjectStoreState } from '../../stores/projectStore';
import { createFreshProjectMetadata } from '../createFreshProjectMetadata';

import { setAutoSaveHandle } from './helpers/autoSaveHandle';
import { forgetPreviousProjectFolder } from './helpers/forgetPreviousProjectFolder';
import { markOutgoingProjectDirtyAfterAbort } from './helpers/markOutgoingProjectDirtyAfterAbort';
import {
    resetCrdtProjectWithTransportStopped,
    type OutgoingProjectDisposition,
    type ReplacedProject,
} from './helpers/resetCrdtProjectWithTransportStopped';
import { resetModuleStoresToDefault } from './helpers/resetModuleStoresToDefault';
import { retainedProjectTransition } from './helpers/retainedProjectTransition';
import {
    projectLoadEpoch,
    type ProjectLoadTransaction,
    runProjectLoadTransaction,
} from './helpers/runProjectLoadTransaction';
import { savedProjectWitness } from './helpers/savedProjectWitness';
import { stopActiveAutoSave } from './helpers/stopActiveAutoSave';

type NewProjectOptions = {
    /** `discard` when the replacement exists to drop the outgoing project's unsaved state. */
    readonly outgoingProject?: OutgoingProjectDisposition;
    /** The caller keeps this true only while the user still wants this replacement. */
    readonly shouldProceed?: () => boolean;
};

type NewProjectAuthority = Pick<ReplacedProject, 'finalize'> & {
    rootIdentity: string | undefined;
    audioReady: boolean;
};

type ActivateNewProjectInput = {
    name: string;
    outgoingProject: OutgoingProjectDisposition;
    shouldProceed: () => boolean;
    transaction: ProjectLoadTransaction;
};

function failNewProjectActivation({ transaction }: Pick<ActivateNewProjectInput, 'transaction'>): void {
    if (!transaction.isCurrent() && !transaction.canActivate()) {
        return;
    }
    if (retainedProjectTransition.restoreAfterAbort(transaction)) {
        markOutgoingProjectDirtyAfterAbort();
    }
}

/**
 * Publish the failure surface for a throw past the authority switch.
 *
 * Not an abort: the previous project is out of the repository and out of the
 * stores, so restoring the transient flags would present an empty project as a
 * normally opened session, and restarting autosave would compact that empty
 * project over the user's own on disk. Nothing has compacted, so IndexedDB
 * still holds their project and a reload restores it.
 */
function failNewProjectAfterAuthorityReplaced(name: string): void {
    try {
        projectLoadFailureStore.set({
            message: 'Your previous session was closed to create a new project, and the new project failed to open.',
            projectName: name,
        });
    } catch (error) {
        logger.error(new Error('[newProject] Failed to publish the activation failure', { cause: error }));
    }
}

/**
 * Settle the reset marker for an activation that failed past the switch.
 *
 * The marker is settled on every path past the switch, as the other project
 * replacements do it: the new project never became durable, and finalization is
 * what records that where the next boot reads it. Autosave stays stopped either
 * way — there is no project here worth compacting.
 */
async function settleAbandonedNewProjectReset(replaced: ReplacedProject | null): Promise<void> {
    if (replaced === null) {
        return;
    }
    const outcome = await replaced.finalize();
    if (outcome !== 'finalized') {
        logger.warn(`[newProject] Abandoned project reset did not finalize (${outcome}).`);
    }
}

function restorePreviousProjectRuntime(): void {
    let stripsRestored = false;
    try {
        stripsRestored =
            retainedProjectTransition.runWithoutOutgoingEditTracking(() => ensureTrackStrips()).status === 'ready';
    } catch (error) {
        logger.warn('[newProject] Previous audio graph restoration failed:', error);
    }
    if (stripsRestored) {
        // The reset above released every monitor capture, so the previous
        // project's 'on' tracks must re-arm against the strips just rebuilt.
        // The law settles every start, so a refusal cannot fail this restore.
        void rearmInputMonitoring(trackStore.value?.tracks ?? []);
    }
    // The rebuild above consumed the live state the teardown carried; only the
    // plugins it could not read come back without their edits.
    settleProjectSwitchPluginTeardown('refused');
    try {
        setAutoSaveHandle(startCrdtAutoSave());
    } catch (error) {
        logger.warn('[newProject] Previous autosave restoration failed:', error);
    }
}

async function prepareNewProjectSwitch({
    shouldProceed,
    transaction,
}: Pick<ActivateNewProjectInput, 'shouldProceed' | 'transaction'>): Promise<boolean | null> {
    if (!(await transaction.prepare()) || !shouldProceed()) {
        return null;
    }

    // Hold explicit launch intent while the shared engine loads its worklets.
    // The outgoing runtime and project authority still belong to the old project.
    let audioReady = false;
    try {
        await ensureAudioEngineInitialized();
        audioReady = true;
    } catch (error) {
        logger.warn('[newProject] Audio initialization failed before Master strip projection:', error);
    }

    return shouldProceed() && transaction.activate() ? audioReady : null;
}

/**
 * Tear the previous project down and switch the CRDT authority to a new one.
 *
 * `null` means the previous project is still the live one or its loss has
 * already been published; either way the bookkeeping for that outcome is done
 * and the caller only has to stop.
 */
async function switchToNewProject({
    name,
    outgoingProject,
    shouldProceed,
    transaction,
}: ActivateNewProjectInput): Promise<NewProjectAuthority | null> {
    let graphTeardownStarted = false;
    let previousPersistenceStopped = false;
    let authorityReplaced = false;
    let rootIdentity: string | undefined;
    // Hoisted out of the try: a throw past the switch has to be able to settle
    // the reset this activation began.
    let replaced: ReplacedProject | null = null;
    // A caller's withdrawal starts no transaction, so it never supersedes this
    // one: every check before the switch asks the caller as well.
    const shouldContinue = (): boolean => transaction.isCurrent() && shouldProceed();
    try {
        const audioReady = await prepareNewProjectSwitch({ shouldProceed, transaction });
        if (audioReady === null) {
            failNewProjectActivation({ transaction });
            transaction.abandon();
            return null;
        }

        const releaseRuntimeTransition = await projectLoadEpoch.acquireRuntimeTransition();
        try {
            await stopPlayback();
            if (!shouldContinue()) {
                failNewProjectActivation({ transaction });
                return null;
            }
            stopActiveAutoSave();
            previousPersistenceStopped = true;
            graphTeardownStarted = true;
            retainedProjectTransition.runWithoutOutgoingEditTracking(resetAudioGraph);
            await unloadPluginsBeforeProjectSwitch();
            if (!shouldContinue()) {
                restorePreviousProjectRuntime();
                failNewProjectActivation({ transaction });
                return null;
            }
            // The reset refuses a transport rolling at the switch itself, and
            // this stops it and asks again; see `resetCrdtProjectWithTransportStopped`.
            const reset = await resetCrdtProjectWithTransportStopped(
                name,
                () => {
                    authorityReplaced = true;
                    rootIdentity = captureProjectRootIdentity();
                },
                shouldContinue,
                outgoingProject
            );
            if (reset.status === 'refused') {
                // Decided before the switch, so nothing was replaced: the
                // previous project is intact and this is an ordinary abort.
                logger.warn(`[newProject] Project reset refused (${reset.reason})`);
                restorePreviousProjectRuntime();
                failNewProjectActivation({ transaction });
                return null;
            }
            replaced = reset;
            // Point of no return: the fresh project owns the document now, so
            // the old project's latched pedals can no longer be replayed.
            forgetProjectLatchedPedals();
            return { finalize: reset.finalize, rootIdentity, audioReady };
        } finally {
            releaseRuntimeTransition();
        }
    } catch (error) {
        logger.warn('[newProject] Failed to activate project:', error);
        if (authorityReplaced) {
            await settleAbandonedNewProjectReset(replaced);
            failNewProjectAfterAuthorityReplaced(name);
            return null;
        }
        if (graphTeardownStarted || previousPersistenceStopped) {
            restorePreviousProjectRuntime();
        }
        failNewProjectActivation({ transaction });
        transaction.abandon();
        return null;
    }
}

function bindFreshUndoHistory(projectId: string | undefined, rootIdentity: string | undefined): void {
    if (
        rootIdentity !== undefined &&
        rootIdentity === captureProjectRootIdentity() &&
        projectId !== undefined &&
        projectStore.value?.projectId === projectId
    ) {
        reconcileSessionUndoForProject({ projectId, captureWitness: captureDurableDocumentWitness });
    }
}

function projectFreshMasterStrip(
    trackId: string,
    { audioReady, rootIdentity }: Pick<NewProjectAuthority, 'audioReady' | 'rootIdentity'>
): void {
    if (!audioReady || rootIdentity === undefined || rootIdentity !== captureProjectRootIdentity()) {
        return;
    }
    // Resolve Master before the first live audition, as the rebuilt graph does
    // after Play or reopen.
    const outcome = projectTrackToLiveStrip({ trackId });
    if (outcome?.acceptance !== 'accepted' || outcome.application !== 'applied') {
        throw new Error(outcome?.reason ?? `No runtime projection outcome for new Master track ${trackId}`);
    }
}

function publishFreshProjectMetadata(name: string): ProjectStoreState['projectId'] {
    const metadata = createFreshProjectMetadata({ name, loading: false, initialized: true });
    projectStore.set({
        ...metadata,
        // The newly published identity is durable only after initial compaction.
        identityPersistencePending: true,
    });
    return metadata.projectId;
}

async function finalizeNewProjectPersistence(input: {
    finalize: NewProjectAuthority['finalize'];
    publishedProjectId: string | undefined;
    cleanWitness: string | null;
    onAutosaveReady: () => void;
}): Promise<boolean> {
    const { finalize, publishedProjectId, cleanWitness, onAutosaveReady } = input;
    try {
        const outcome = await finalize();
        if (outcome !== 'finalized') {
            logger.warn(`[newProject] Project reset did not finalize (${outcome}); the project is not durable yet.`);
            return false;
        }
        onAutosaveReady();
        const current = projectStore.value;
        if (current?.identityPersistencePending && current.projectId === publishedProjectId) {
            projectStore.set({ ...current, identityPersistencePending: false });
        }
        if (publishedProjectId !== undefined && projectStore.value?.projectId === publishedProjectId) {
            await savedProjectWitness.recordCleanProjectWitness(publishedProjectId, cleanWitness);
        }
        return true;
    } catch (error) {
        logger.warn('[newProject] Project reset finalization failed:', error);
        return false;
    }
}

/** Populate, publish and make durable the project the authority switch installed. */
async function commitNewProject({
    name,
    finalize,
    rootIdentity,
    audioReady,
}: { name: string } & NewProjectAuthority): Promise<true> {
    let degraded = false;
    function runCommittedStep<Result>(
        step: string,
        operation: () => Result,
        failureScope: 'startup' | 'runtime' = 'startup'
    ): Result | undefined {
        try {
            return operation();
        } catch (error) {
            // A live graph refusal does not unbind an otherwise healthy document's undo history.
            degraded ||= failureScope === 'startup';
            logger.warn(`[newProject] Committed project activation failed during ${step}:`, error);
            return undefined;
        }
    }

    try {
        await clearRuntimeCachedAudioBuffers();
    } catch (error) {
        degraded = true;
        logger.warn('[newProject] Committed native material retirement failed:', error);
    }

    runCommittedStep('action history projection', projectActionHistoryToStore);
    runCommittedStep('module store reset', () => resetModuleStoresToDefault({ createNewMidiProbabilitySeed: true }));
    runCommittedStep('arrangement reset', () => arrangementStore.set(structuredClone(defaultArrangementStoreState)));
    const master = runCommittedStep('master track creation', () =>
        addTrack({ name: 'Master', kind: 'master', select: false })
    );
    // The reset and master creation enqueue CRDT-backed store writes. Commit them
    // while loading is still true so their terminal projection cannot mark a
    // freshly created project dirty after clean metadata is published.
    const initialWritesDrained = runCommittedStep('initial Automerge storage write drain', () => {
        flushAutomergeStorageWrites();
        return true;
    });
    if (master && initialWritesDrained) {
        runCommittedStep(
            'master strip projection',
            () => projectFreshMasterStrip(master.id, { audioReady, rootIdentity }),
            'runtime'
        );
    }
    const publishedProjectId = runCommittedStep('project metadata publication', () =>
        publishFreshProjectMetadata(name)
    );
    runCommittedStep('project metadata Automerge storage write drain', flushAutomergeStorageWrites);
    const cleanWitness = !projectStore.value?.dirty ? savedProjectWitness.captureCleanProjectWitness() : null;
    runCommittedStep('project cache removal', removeProjectJson);
    runCommittedStep('undo history reset', clearUndoHistory);
    // Bind the empty history before persistence can stamp it or another edit
    // can arrive. The old stacks were cleared when the new identity took over.
    if (!degraded) {
        runCommittedStep('undo history ownership', () => bindFreshUndoHistory(publishedProjectId, rootIdentity));
    }

    try {
        await compactProject();
    } catch (error) {
        degraded = true;
        logger.warn('[newProject] Initial CRDT snapshot persistence failed:', error);
    }

    // The reset marker is settled whether or not that snapshot landed: a failed
    // compaction leaves the replacement non-durable, and finalization is what
    // writes that conclusion where the next boot reads it. Autosave stays
    // stopped until it answers, because an autosave compacting this project
    // would race the compare-and-swap deciding whether the reset is kept.
    const finalized = await finalizeNewProjectPersistence({
        finalize,
        publishedProjectId,
        cleanWitness,
        onAutosaveReady: () => runCommittedStep('autosave start', () => setAutoSaveHandle(startCrdtAutoSave())),
    });
    if (!finalized) {
        degraded = true;
    }

    if (degraded) {
        logger.warn('[newProject] Project activated with recovery errors; save before closing.');
    }
    return true;
}

async function activateNewProject(input: ActivateNewProjectInput): Promise<boolean> {
    const replaced = await switchToNewProject(input);
    if (replaced === null) {
        return false;
    }
    const committed = await commitNewProject({ name: input.name, ...replaced });
    if (!committed) {
        return false;
    }
    await forgetPreviousProjectFolder(
        projectStore.value?.projectId,
        'New project opened, but this browser could not update its startup folder.'
    );
    return true;
}

export function newProject(
    name = 'Untitled Project',
    { outgoingProject = 'save-closed-takes', shouldProceed = () => true }: NewProjectOptions = {}
): Promise<boolean> {
    const transaction = runProjectLoadTransaction();
    const currentProject = projectStore.value;
    if (currentProject) {
        retainedProjectTransition.claimLoading(currentProject, { loading: true, initialized: false }, transaction);
    }
    return activateNewProject({ name, outgoingProject, shouldProceed, transaction });
}
