import { logger } from '#/infra/logger/appLogger';
import { batchStoreUpdates } from '#/infra/store/createStore';
import { migrateTrimmedClipPassTakes } from '#/modules/Arrangement/useCases';
import {
    clearRuntimeCachedAudioBuffers,
    getAudioContext,
    importCachedAudioBuffers,
    prepareCachedAudioBuffersFromIdb,
} from '#/modules/AudioEngine/useCases';
import { clearUndoHistory, executeAppAction, reconcileSessionUndoForProject } from '#/modules/Command/useCases';
import {
    captureDurableDocumentWitness,
    compactProject,
    DOC_PREFIX_ROOT,
    getCrdtDoc,
    loadCrdtProject,
    persistCrdtProject,
    projectCrdtToStores,
    startCrdtAutoSave,
} from '#/modules/CrdtDocument/useCases';
import { migrateAbsoluteMidiNotes, readLegacyChordTrackMigration } from '#/modules/MIDI/useCases';

import {
    projectDirectoryBinding,
    type ProjectDirectoryBinding,
} from '../../repositories/project/projectDirectoryBinding';
import { projectLoadFailureStore } from '../../stores/projectLoadFailureStore';
import { projectStore } from '../../stores/projectStore';
import { finishProjectLoading } from '../finishProjectLoading';
import { getDurableProjectOwnerId } from '../getDurableProjectOwnerId';
import { reportProjectLoadFailure } from '../reportProjectLoadFailure';

import { setAutoSaveHandle } from './helpers/autoSaveHandle';
import { collectTrackStateAudioBufferIds } from './helpers/collectTrackStateAudioBufferIds';
import { markOutgoingProjectDirtyAfterAbort } from './helpers/markOutgoingProjectDirtyAfterAbort';
import { markProjectDurabilityPending } from './helpers/markProjectDurabilityPending';
import {
    type OutgoingProjectDisposition,
    type ReplacedProject,
} from './helpers/replaceCrdtProjectWithTransportStopped';
import { resetModuleStoresToDefault } from './helpers/resetModuleStoresToDefault';
import { retainedProjectTransition } from './helpers/retainedProjectTransition';
import { runProjectLoadTransaction, type ProjectLoadTransaction } from './helpers/runProjectLoadTransaction';
import { stopActiveAutoSave } from './helpers/stopActiveAutoSave';
import { switchToDirectoryDocument } from './helpers/switchToDirectoryDocument';
import { unsavedClosedTakes } from './helpers/unsavedClosedTakes';
import { verifyAudioBufferReferences } from './helpers/verifyAudioBufferReferences';
import { migrateActiveProjectIdentity } from './migrateActiveProjectIdentity';
import { prepareProjectDirectoryRead, type PreparedProjectDirectoryRead } from './projectDirectoryRead';
import { projectOriginalMediaPort } from './projectOriginalMediaPort';
import { readProjectIdentityTransitionDependencies } from './readProjectIdentityTransitionDependencies';
import { whenProjectIdentityTransitionDependenciesConfigured } from './whenProjectIdentityTransitionDependenciesConfigured';

const { loadProjectDirectoryBinding, rememberProjectDirectoryRoot } = projectDirectoryBinding;

type LoadProjectInput = {
    directory?: PreparedProjectDirectoryRead;
    transaction?: ProjectLoadTransaction;
    explicit?: boolean;
    /** `discard` when the user chose to leave the outgoing project without saving. */
    outgoingProject?: OutgoingProjectDisposition;
    shouldProceed?: () => boolean;
    shouldContinue?: () => boolean;
};

type PreparedDirectoryAudio = NonNullable<Awaited<ReturnType<typeof importCachedAudioBuffers>>>;
type PreparedBuffers =
    PreparedDirectoryAudio | NonNullable<Awaited<ReturnType<typeof prepareCachedAudioBuffersFromIdb>>>;

function publishPostSwitchFailure(directory: PreparedProjectDirectoryRead | undefined, loadingSet: boolean): void {
    if (!directory && !loadingSet && !projectStore.value?.loading) {
        return;
    }
    reportProjectLoadFailure({
        message: 'Your previous session was closed to open this project, and the project failed to open.',
        projectName: directory?.projectName ?? projectStore.value?.name ?? 'Untitled Project',
    });
}

async function resolveBootDirectory(
    canActivate: () => boolean
): Promise<{ binding: ProjectDirectoryBinding | null; directory: PreparedProjectDirectoryRead | undefined }> {
    if (typeof window.showDirectoryPicker !== 'function') {
        return { binding: null, directory: undefined };
    }
    const binding = await loadProjectDirectoryBinding('last');
    if (!binding || !canActivate()) {
        return { binding: null, directory: undefined };
    }
    const directory = await prepareProjectDirectoryRead(binding, canActivate);
    return { binding, directory };
}

async function prepareDirectoryAudio(
    directory: PreparedProjectDirectoryRead,
    canProceedBeforeSwitch: () => boolean,
    isTransactionCurrent: () => boolean,
    signal: AbortSignal
): Promise<PreparedDirectoryAudio | null> {
    await projectOriginalMediaPort.restore(
        directory.projectId,
        directory.media,
        canProceedBeforeSwitch,
        'committed-folder'
    );
    if (!canProceedBeforeSwitch()) {
        return null;
    }
    const prepared = await importCachedAudioBuffers({
        audioContext: getAudioContext(),
        buffers: directory.frozenAudioBuffers,
        decodedBuffers: directory.decodedAudioBuffers,
        decodedDurabilitySources: directory.decodedDurabilitySources,
        signal,
        cacheIds: [...Object.keys(directory.decodedAudioBuffers), ...Object.keys(directory.frozenAudioBuffers)],
        // Retained past the authority switch by `prepared.publish()`; must track
        // transaction ownership rather than pre-switch `shouldProceed` (e.g.
        // `discardProjectChanges`), matching `replaceProjectData`.
        shouldContinue: isTransactionCurrent,
    });
    return prepared && canProceedBeforeSwitch() ? prepared : null;
}

type HydrateLoadedProjectInput = {
    directory: PreparedProjectDirectoryRead | undefined;
    explicit: boolean;
    preparedBuffers: PreparedBuffers;
    isCurrent: () => boolean;
    onLoadingSet: () => void;
};

async function hydrateLoadedProject({
    directory,
    explicit,
    preparedBuffers,
    isCurrent,
    onLoadingSet,
}: HydrateLoadedProjectInput): Promise<boolean> {
    try {
        if (directory) {
            await clearRuntimeCachedAudioBuffers({
                retainedIds: new Set([
                    ...Object.keys(directory.decodedAudioBuffers),
                    ...Object.keys(directory.frozenAudioBuffers),
                ]),
            });
            if (!isCurrent()) {
                return false;
            }
        }
        // Explicit non-directory loads publish the transition while the outgoing
        // arrangement still owns the current offsets, so working-view persistence
        // can flush before hydration. Implicit startup restore is not abortable.
        const outgoingProjectState = projectStore.value;
        if (!directory && explicit && outgoingProjectState && !outgoingProjectState.loading) {
            projectStore.set({ ...outgoingProjectState, loading: true });
            onLoadingSet();
        }
        batchStoreUpdates(() => {
            preparedBuffers.publish();
            // Reset in-memory module/device state, then discard the reset writes at
            // the projection boundary before hydrating the newly loaded authority.
            resetModuleStoresToDefault({ resetGrooveTemplates: false, resetMidiState: false, resetYeastState: false });
            projectCrdtToStores({ resetProjections: true });
            migrateAbsoluteMidiNotes();
            migrateTrimmedClipPassTakes();

            // Buffers that failed to resolve out of IndexedDB are simply absent from
            // the cache — nothing above throws for them. Scan the hydrated track
            // state against the cache so the absence becomes a counted, inspectable
            // record instead of silent playback. Runs after `publish()` and
            // `projectCrdtToStores` so both sides of the comparison are current.
            verifyAudioBufferReferences();

            // `getDurableProjectOwnerId()` is not usable here: it demands
            // `initialized`, which this batch has not flipped true yet, so it
            // would read undefined for every restore. The raw projectId
            // `projectCrdtToStores` just hydrated is compared instead.
            reconcileSessionUndoForProject({
                projectId: projectStore.value?.projectId,
                captureWitness: captureDurableDocumentWitness,
            });
            if (directory && explicit) {
                clearUndoHistory();
            }
        });
        return true;
    } finally {
        if ('cancel' in preparedBuffers) {
            preparedBuffers.cancel();
        }
    }
}

async function persistDirectorySnapshot(
    preparedBuffers: PreparedBuffers,
    finalizeDirectoryReset: () => Promise<boolean>,
    isCurrent: () => boolean
): Promise<{ status: 'aborted' } | { status: 'persisted'; durable: boolean }> {
    if (!isCurrent()) {
        return { status: 'aborted' };
    }
    if ('persist' in preparedBuffers) {
        const persisted = await preparedBuffers.persist();
        if (!isCurrent()) {
            return { status: 'aborted' };
        }
        if (!persisted) {
            throw new Error('Project directory PCM could not be persisted');
        }
    }
    await compactProject();
    if (!isCurrent()) {
        return { status: 'aborted' };
    }
    const durable = await finalizeDirectoryReset();
    if (!isCurrent()) {
        return { status: 'aborted' };
    }
    if (!durable) {
        markProjectDurabilityPending();
    }
    return { status: 'persisted', durable };
}

async function runLegacyChordTrackMigration(
    rootDoc: { chordTrack?: unknown } | undefined,
    isCurrent: () => boolean
): Promise<boolean> {
    if (!rootDoc || Object.hasOwn(rootDoc, 'chordTrack')) {
        return true;
    }
    const migration = readLegacyChordTrackMigration();
    if (!migration) {
        return true;
    }
    await executeAppAction(migration.action, {
        shouldExecute: isCurrent,
        skipMacroRecording: true,
        skipUndo: true,
    });
    if (!isCurrent()) {
        return false;
    }
    await persistCrdtProject();
    if (!isCurrent()) {
        return false;
    }
    migration.remove();
    return true;
}

function restoreRetainedProjectOnAbort(transaction: ProjectLoadTransaction): void {
    if (!transaction.isCurrent() && !transaction.canActivate()) {
        return;
    }
    if (retainedProjectTransition.restoreAfterAbort(transaction)) {
        markOutgoingProjectDirtyAfterAbort();
    }
}

async function prepareLoadProjectTransaction(
    transaction: ProjectLoadTransaction,
    yieldsToInFlight: boolean,
    canContinue: () => boolean
): Promise<boolean> {
    if (!yieldsToInFlight && transaction.canActivate()) {
        retainedProjectTransition.adoptOwner(transaction);
    }
    try {
        const prepared = await transaction.prepare();
        if (prepared && yieldsToInFlight && transaction.canActivate()) {
            retainedProjectTransition.adoptOwner(transaction);
        }
        if (!prepared || !canContinue() || !transaction.activate()) {
            if (prepared) {
                restoreRetainedProjectOnAbort(transaction);
            }
            transaction.abandon();
            return false;
        }
        return true;
    } catch (error) {
        restoreRetainedProjectOnAbort(transaction);
        transaction.abandon();
        logger.error(new Error('Failed to end collaboration before loading project', { cause: error }));
        return false;
    }
}

type DirectoryLoadOutcome =
    | { status: 'aborted' }
    | {
          status: 'ready';
          preparedDirectoryAudio: PreparedDirectoryAudio;
          replacedDirectory: ReplacedProject;
          loadingSetByThisLoad: boolean;
      };

async function loadIncomingDirectorySource({
    directory,
    explicit,
    outgoingProject,
    canProceedBeforeSwitch,
    isTransactionCurrent,
    transaction,
}: {
    directory: PreparedProjectDirectoryRead;
    explicit: boolean;
    outgoingProject: OutgoingProjectDisposition | undefined;
    canProceedBeforeSwitch: () => boolean;
    isTransactionCurrent: () => boolean;
    transaction: ProjectLoadTransaction;
}): Promise<DirectoryLoadOutcome> {
    let preparedDirectoryAudio: PreparedDirectoryAudio | null;
    try {
        preparedDirectoryAudio = await prepareDirectoryAudio(
            directory,
            canProceedBeforeSwitch,
            isTransactionCurrent,
            transaction.signal
        );
        if (!preparedDirectoryAudio) {
            restoreRetainedProjectOnAbort(transaction);
            return { status: 'aborted' };
        }
    } catch (error) {
        restoreRetainedProjectOnAbort(transaction);
        if (!canProceedBeforeSwitch()) {
            return { status: 'aborted' };
        }
        logger.error(new Error('[loadProject] CRDT load failed; preserving persisted project', { cause: error }));
        throw error;
    }
    const switched = await switchToDirectoryDocument({
        directory,
        explicit,
        outgoingProject,
        canProceedBeforeSwitch,
        isTransactionCurrent,
        transaction,
    });
    if (switched.status === 'aborted') {
        return { status: 'aborted' };
    }
    return {
        status: 'ready',
        preparedDirectoryAudio,
        replacedDirectory: switched.replaced,
        loadingSetByThisLoad: switched.loadingSetByThisLoad,
    };
}

async function loadIncomingCrdtFallback({
    outgoingProject,
    canProceedBeforeSwitch,
    isTransactionCurrent,
    transaction,
}: {
    outgoingProject: OutgoingProjectDisposition | undefined;
    canProceedBeforeSwitch: () => boolean;
    isTransactionCurrent: () => boolean;
    transaction: ProjectLoadTransaction;
}): Promise<boolean> {
    try {
        const loaded = await loadCrdtProject({ shouldCommit: canProceedBeforeSwitch });
        if (!loaded) {
            restoreRetainedProjectOnAbort(transaction);
            if (!canProceedBeforeSwitch()) {
                return false;
            }
            finishProjectLoading();
            return false;
        }
        retainedProjectTransition.commitAuthority();
        if (!isTransactionCurrent()) {
            return false;
        }
        if (outgoingProject === 'discard') {
            unsavedClosedTakes.acknowledgeAll();
        }
        return true;
    } catch (error) {
        restoreRetainedProjectOnAbort(transaction);
        if (!canProceedBeforeSwitch()) {
            return false;
        }
        logger.error(new Error('[loadProject] CRDT load failed; preserving persisted project', { cause: error }));
        throw error;
    }
}

export async function loadProject({
    directory: providedDirectory,
    transaction: providedTransaction,
    explicit = false,
    outgoingProject,
    shouldProceed,
    shouldContinue = () => true,
}: LoadProjectInput = {}): Promise<boolean> {
    const canContinue = () => shouldContinue() && shouldProceed?.() !== false;
    await whenProjectIdentityTransitionDependenciesConfigured();
    if (!canContinue()) {
        return false;
    }
    // Boot restore is subordinate: if the user picked a project on the
    // LaunchScreen while `initializeAudioEngine()` was resolving, that
    // transition is already preparing and must win.
    const transaction = providedTransaction ?? runProjectLoadTransaction({ yieldToInFlight: true });
    const canActivate = () => transaction.canActivate() && canContinue();
    // `shouldProceed` governs continuation strictly up to the authority switch;
    // once authority switches (e.g. `discardProjectChanges`), only the load
    // transaction itself and caller disposal (`shouldContinue`) govern completion.
    const isTransactionCurrent = () => transaction.isCurrent() && shouldContinue();
    const canProceedBeforeSwitch = () => isTransactionCurrent() && shouldProceed?.() !== false;
    let directory = providedDirectory;
    let bootBinding: ProjectDirectoryBinding | null = null;
    try {
        if (!directory && !explicit) {
            const resolved = await resolveBootDirectory(canActivate);
            bootBinding = resolved.binding;
            directory = resolved.directory;
        }
    } catch (error) {
        if (!canActivate()) {
            return false;
        }
        throw error;
    }
    if (!canActivate()) {
        return false;
    }
    const yieldsToInFlight = providedTransaction === undefined;
    if (!(await prepareLoadProjectTransaction(transaction, yieldsToInFlight, canContinue))) {
        return false;
    }

    let preparedDirectoryAudio: PreparedDirectoryAudio | null = null;
    let replacedDirectory: ReplacedProject | null = null;
    let directoryResetFinalized = false;
    let loadingSetByThisLoad = false;

    async function finalizeDirectoryReset(): Promise<boolean> {
        if (replacedDirectory === null || directoryResetFinalized) {
            return false;
        }
        directoryResetFinalized = true;
        try {
            const outcome = await replacedDirectory.finalize();
            if (outcome === 'finalized') {
                return true;
            }
            logger.error(new Error(`[loadProject] Project directory reset did not finalize (${outcome})`));
            return false;
        } catch (finalizeError) {
            logger.error(
                new Error('[loadProject] Project directory reset finalization failed', { cause: finalizeError })
            );
            return false;
        }
    }

    if (directory) {
        const directoryOutcome = await loadIncomingDirectorySource({
            directory,
            explicit,
            outgoingProject,
            canProceedBeforeSwitch,
            isTransactionCurrent,
            transaction,
        });
        if (directoryOutcome.status === 'aborted') {
            return false;
        }
        preparedDirectoryAudio = directoryOutcome.preparedDirectoryAudio;
        replacedDirectory = directoryOutcome.replacedDirectory;
        loadingSetByThisLoad = directoryOutcome.loadingSetByThisLoad;
    } else if (
        !(await loadIncomingCrdtFallback({
            outgoingProject,
            canProceedBeforeSwitch,
            isTransactionCurrent,
            transaction,
        }))
    ) {
        return false;
    }

    if (!isTransactionCurrent()) {
        await finalizeDirectoryReset();
        return false;
    }

    let directoryDurable = true;
    try {
        const rootDoc = getCrdtDoc<{ chordTrack?: unknown; tracks?: unknown }>(DOC_PREFIX_ROOT);
        const referencedBufferIds = collectTrackStateAudioBufferIds(rootDoc?.tracks);
        const preparedBuffers =
            preparedDirectoryAudio ??
            (await prepareCachedAudioBuffersFromIdb({
                audioContext: getAudioContext(),
                bufferIds: referencedBufferIds,
                shouldContinue: isTransactionCurrent,
            }));
        if (!preparedBuffers || !isTransactionCurrent()) {
            if (preparedBuffers && 'cancel' in preparedBuffers) {
                preparedBuffers.cancel();
            }
            await finalizeDirectoryReset();
            return false;
        }

        const hydrated = await hydrateLoadedProject({
            directory,
            explicit,
            preparedBuffers,
            isCurrent: isTransactionCurrent,
            onLoadingSet: () => {
                loadingSetByThisLoad = true;
            },
        });
        if (!hydrated) {
            await finalizeDirectoryReset();
            return false;
        }

        if (directory) {
            const persisted = await persistDirectorySnapshot(
                preparedBuffers,
                finalizeDirectoryReset,
                isTransactionCurrent
            );
            if (persisted.status === 'aborted') {
                await finalizeDirectoryReset();
                return false;
            }
            directoryDurable = persisted.durable;
        }

        await migrateActiveProjectIdentity();
        if (!isTransactionCurrent()) {
            return false;
        }

        // Outside the batch on purpose: `batchStoreUpdates` defers subscriber
        // notification to the end of the batch, so clearing `loading` here keeps
        // the dirty tracker from flagging hydration as a user edit (audit M-011).
        projectLoadFailureStore.set(null);
        const project = projectStore.value;
        if (project?.loading) {
            projectStore.set({ ...project, loading: false, initialized: true });
        }

        const durableOwnerId = getDurableProjectOwnerId();
        if (!isTransactionCurrent() || (!durableOwnerId && (!directory || directoryDurable))) {
            return false;
        }
        if (durableOwnerId) {
            await readProjectIdentityTransitionDependencies().resumeDurableAssetOwnerHandoffsAfterProjectLoad?.({
                ownerId: durableOwnerId,
                isCurrent: () => isTransactionCurrent() && getDurableProjectOwnerId() === durableOwnerId,
                signal: transaction.signal,
            });
            if (!isTransactionCurrent()) {
                return false;
            }
        }

        if (directory) {
            await projectOriginalMediaPort.activate(
                directory.projectId,
                [...directory.media.keys()],
                isTransactionCurrent
            );
            if (!isTransactionCurrent()) {
                return false;
            }
        }

        // Legacy chord migration writes to CRDT persistence, and autosave
        // begins incremental persistence; both wait until a directory load has
        // finalized its replacement durability.
        if (!directory || directoryDurable) {
            if (!(await runLegacyChordTrackMigration(rootDoc, isTransactionCurrent))) {
                return false;
            }
            stopActiveAutoSave();
            setAutoSaveHandle(startCrdtAutoSave());
        }
        if (bootBinding) {
            // The durable bookmark already owns this folder; a later Save uses it
            // instead of asking for the folder again.
            rememberProjectDirectoryRoot(bootBinding.projectId, bootBinding.root);
        }

        return true;
    } catch (error) {
        await finalizeDirectoryReset();
        if (!isTransactionCurrent()) {
            return false;
        }
        publishPostSwitchFailure(directory, loadingSetByThisLoad);
        throw error;
    }
}
