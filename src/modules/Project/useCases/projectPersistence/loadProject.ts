import { logger } from '#/infra/logger/appLogger';
import { batchStoreUpdates } from '#/infra/store/createStore';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { migrateTrimmedClipPassTakes } from '#/modules/Arrangement/useCases';
import {
    clearRuntimeCachedAudioBuffers,
    ensureAudioEngineInitialized,
    getAudioContext,
    prepareCachedAudioBuffersFromIdb,
} from '#/modules/AudioEngine/useCases';
import { clearUndoHistory, executeAppAction, reconcileSessionUndoForProject } from '#/modules/Command/useCases';
import {
    captureDurableDocumentWitness,
    captureProjectRootIdentity,
    compactProject,
    DOC_PREFIX_ROOT,
    getCrdtDoc,
    persistCrdtProject,
    projectCrdtToStores,
    startCrdtAutoSave,
} from '#/modules/CrdtDocument/useCases';
import { migrateAbsoluteMidiNotes, readLegacyChordTrackMigration } from '#/modules/MIDI/useCases';
import { ensureTrackStrips, isTransportIdle } from '#/modules/Transport/useCases';
import { readCommittedLoopStation } from '#/utils/loopStationProjectData';

import { projectOriginalMediaPort } from '../../ports/projectOriginalMediaPort';
import {
    projectDirectoryBinding,
    type ProjectDirectoryBinding,
} from '../../repositories/project/projectDirectoryBinding';
import { setOpenProjectAudioArrivesFromSession } from '../../stores/projectAudioArrival';
import { projectLoadFailureStore, type ProjectLoadFailureState } from '../../stores/projectLoadFailureStore';
import { projectStore } from '../../stores/projectStore';
import { getDurableProjectOwnerId } from '../getDurableProjectOwnerId';
import { reportProjectLoadFailure } from '../reportProjectLoadFailure';

import { setAutoSaveHandle } from './helpers/autoSaveHandle';
import { clearProjectLoadingState } from './helpers/clearProjectLoadingState';
import { collectTrackStateAudioBufferIds } from './helpers/collectTrackStateAudioBufferIds';
import {
    type IncomingProjectSourceResult,
    loadIncomingProjectSource,
    type PreparedDirectoryAudio,
} from './helpers/loadIncomingProjectSource';
import { markProjectDurabilityPending } from './helpers/markProjectDurabilityPending';
import { migrateLoadedLegacyVcaGroups } from './helpers/migrateLoadedLegacyVcaGroups';
import { prepareBrowserAudioWithFolderFallback } from './helpers/prepareBrowserAudioWithFolderFallback';
import { type OutgoingProjectDisposition } from './helpers/replaceCrdtProjectWithTransportStopped';
import { resetModuleStoresToDefault } from './helpers/resetModuleStoresToDefault';
import { runProjectLoadTransaction, type ProjectLoadTransaction } from './helpers/runProjectLoadTransaction';
import { savedProjectWitness } from './helpers/savedProjectWitness';
import { settleBootFolderLink } from './helpers/settleBootFolderLink';
import { stopActiveAutoSave } from './helpers/stopActiveAutoSave';
import { verifyAudioBufferReferences } from './helpers/verifyAudioBufferReferences';
import { migrateActiveProjectIdentity } from './migrateActiveProjectIdentity';
import { prepareProjectDirectoryRead, type PreparedProjectDirectoryRead } from './projectDirectoryRead';
import { readProjectIdentityTransitionDependencies } from './readProjectIdentityTransitionDependencies';
import { whenProjectIdentityTransitionDependenciesConfigured } from './whenProjectIdentityTransitionDependenciesConfigured';

const { loadProjectDirectoryBinding } = projectDirectoryBinding;

type LoadProjectInput = {
    directory?: PreparedProjectDirectoryRead;
    transaction?: ProjectLoadTransaction;
    explicit?: boolean;
    /** `discard` when the user chose to leave the outgoing project without saving. */
    outgoingProject?: OutgoingProjectDisposition;
    shouldProceed?: () => boolean;
    shouldContinue?: () => boolean;
    /** The user canceled a question late in the switch; the open project is intact. */
    onUserDeclined?: () => void;
};

type PreparedBuffers =
    | PreparedDirectoryAudio
    | NonNullable<Awaited<ReturnType<typeof prepareCachedAudioBuffersFromIdb>>>
    | NonNullable<Awaited<ReturnType<typeof prepareBrowserAudioWithFolderFallback>>>;

async function restoreIncomingAudioGraph(
    directory: PreparedProjectDirectoryRead | undefined,
    explicit: boolean,
    incomingRootIdentity: string,
    isTransactionCurrent: () => boolean
): Promise<void> {
    if (!directory || !explicit || directory.audioArrivesFromSession) {
        return;
    }
    const stillOwnsProject = () => isTransactionCurrent() && captureProjectRootIdentity() === incomingRootIdentity;

    try {
        await ensureAudioEngineInitialized();
        if (!stillOwnsProject() || !isTransportIdle()) {
            return;
        }
        const result = ensureTrackStrips();
        if (result.status === 'failed') {
            logger.warn('[loadProject] Incoming audio graph restoration failed:', result.reason);
        }
    } catch (error) {
        if (stillOwnsProject()) {
            logger.warn('[loadProject] Incoming audio graph restoration failed:', error);
        }
    }
}

function resolveFailedProjectId(directory: PreparedProjectDirectoryRead | undefined): string | undefined {
    if (directory?.projectId) {
        return directory.projectId;
    }
    const project = projectStore.value;
    if (project?.initialized) {
        return project.projectId;
    }
    return undefined;
}

function buildPostSwitchFailure(directory: PreparedProjectDirectoryRead | undefined): ProjectLoadFailureState {
    const projectId = resolveFailedProjectId(directory);
    let projectName = 'Untitled Project';
    if (directory?.projectName) {
        projectName = directory.projectName;
    } else if (projectStore.value?.name) {
        projectName = projectStore.value.name;
    }
    const failure: ProjectLoadFailureState = {
        message: 'Your previous session was closed to open this project, and the project failed to open.',
        projectName,
    };
    if (projectId) {
        failure.projectId = projectId;
    }
    return failure;
}

function publishPostSwitchFailure(directory: PreparedProjectDirectoryRead | undefined, loadingSet: boolean): void {
    if (!directory && !loadingSet && !projectStore.value?.loading) {
        return;
    }
    reportProjectLoadFailure(buildPostSwitchFailure(directory));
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
        // A shared project or backup copy clears its cache before reading stored audio.
        if (directory && !directory.audioArrivesFromSession && !directory.audioFromBrowserStorage) {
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
            migrateLoadedLegacyVcaGroups();

            // Buffers that failed to resolve out of IndexedDB are simply absent from
            // the cache — nothing above throws for them. Scan the hydrated track
            // state against the cache so the absence becomes a counted, inspectable
            // record instead of silent playback. Runs after `publish()` and
            // `projectCrdtToStores` so both sides of the comparison are current.
            setOpenProjectAudioArrivesFromSession(directory?.audioArrivesFromSession === true);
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

/**
 * For a shared project the runtime cache is cleared before the read, not after it: the read
 * skips a buffer already resident, and a later clear rejects what it prepared from a known source.
 */
async function prepareStoredProjectAudio(
    directory: PreparedProjectDirectoryRead | undefined,
    bufferIds: string[],
    shouldContinue: () => boolean
) {
    if (directory?.audioArrivesFromSession || directory?.audioFromBrowserStorage) {
        await clearRuntimeCachedAudioBuffers({ retainedIds: bufferIds });
    }
    return prepareCachedAudioBuffersFromIdb({ audioContext: getAudioContext(), bufferIds, shouldContinue });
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

function collectRootAudioBufferIds(root: { tracks?: unknown; loopStation?: unknown } | undefined): string[] {
    const bufferIds = new Set(collectTrackStateAudioBufferIds(root?.tracks));
    for (const slot of readCommittedLoopStation(root?.loopStation).slots) {
        bufferIds.add(slot.audioBufferId);
    }
    return [...bufferIds];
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

function notifyIncomingSourceDeclined(
    status: Exclude<IncomingProjectSourceResult['status'], 'ready'>,
    onUserDeclined: LoadProjectInput['onUserDeclined']
): void {
    if (status === 'declined') {
        onUserDeclined?.();
    }
}

async function prepareLoadedAudioBuffers(input: {
    browserFallbackDirectory: PreparedProjectDirectoryRead | undefined;
    preparedDirectoryAudio: PreparedDirectoryAudio | null;
    activeDirectory: PreparedProjectDirectoryRead | undefined;
    referencedBufferIds: string[];
    signal: AbortSignal;
    isTransactionCurrent: () => boolean;
}): Promise<PreparedBuffers | null> {
    if (input.browserFallbackDirectory) {
        return prepareBrowserAudioWithFolderFallback({
            directory: input.browserFallbackDirectory,
            referencedBufferIds: input.referencedBufferIds,
            signal: input.signal,
            isTransactionCurrent: input.isTransactionCurrent,
        });
    }
    if (input.preparedDirectoryAudio) {
        return input.preparedDirectoryAudio;
    }
    const { activeDirectory, referencedBufferIds, isTransactionCurrent } = input;
    return prepareStoredProjectAudio(activeDirectory, referencedBufferIds, isTransactionCurrent);
}

async function persistLoadedProjectAudio(input: {
    browserFallbackDirectory: PreparedProjectDirectoryRead | undefined;
    activeDirectory: PreparedProjectDirectoryRead | undefined;
    preparedBuffers: PreparedBuffers;
    finalizeDirectoryReset: () => Promise<boolean>;
    isTransactionCurrent: () => boolean;
}): Promise<{ status: 'aborted' } | { status: 'ok'; directoryDurable: boolean }> {
    if (input.browserFallbackDirectory) {
        if ('persist' in input.preparedBuffers) {
            const persisted = await input.preparedBuffers.persist();
            if (!input.isTransactionCurrent()) {
                return { status: 'aborted' };
            }
            if (!persisted) {
                logger.warn('[loadProject] Fallback folder PCM could not be persisted');
            }
        }
        return { status: 'ok', directoryDurable: true };
    }
    if (!input.activeDirectory) {
        return { status: 'ok', directoryDurable: true };
    }
    const { preparedBuffers, finalizeDirectoryReset, isTransactionCurrent } = input;
    const persisted = await persistDirectorySnapshot(preparedBuffers, finalizeDirectoryReset, isTransactionCurrent);
    if (persisted.status === 'aborted') {
        await finalizeDirectoryReset();
        return { status: 'aborted' };
    }
    return { status: 'ok', directoryDurable: persisted.durable };
}

function resolveMediaActivationDirectory(
    activeDirectory: PreparedProjectDirectoryRead | undefined,
    browserFallbackDirectory: PreparedProjectDirectoryRead | undefined
): PreparedProjectDirectoryRead | undefined {
    if (activeDirectory) {
        return activeDirectory;
    }
    if (browserFallbackDirectory && browserFallbackDirectory.media.size > 0) {
        return browserFallbackDirectory;
    }
    return undefined;
}

export async function loadProject({
    directory: providedDirectory,
    transaction: providedTransaction,
    explicit = false,
    outgoingProject,
    shouldProceed,
    shouldContinue = () => true,
    onUserDeclined,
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
    const sourceOutcome = await loadIncomingProjectSource({
        directory,
        explicit,
        outgoingProject,
        yieldsToInFlight: providedTransaction === undefined,
        canContinue,
        canProceedBeforeSwitch,
        isTransactionCurrent,
        transaction,
    });
    if (sourceOutcome.status !== 'ready') {
        notifyIncomingSourceDeclined(sourceOutcome.status, onUserDeclined);
        return false;
    }

    const incomingRootIdentity = captureProjectRootIdentity();
    const { preparedDirectoryAudio, replacedDirectory, browserFallbackDirectory } = sourceOutcome;
    const activeDirectory = browserFallbackDirectory ? undefined : directory;
    let directoryResetFinalized = false;
    let loadingSetByThisLoad = sourceOutcome.loadingSetByThisLoad;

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

    if (!isTransactionCurrent()) {
        await finalizeDirectoryReset();
        return false;
    }

    try {
        const rootDoc = getCrdtDoc<{ chordTrack?: unknown; tracks?: unknown; loopStation?: unknown }>(DOC_PREFIX_ROOT);
        const referencedBufferIds = collectRootAudioBufferIds(rootDoc);
        const preparedBuffers = await prepareLoadedAudioBuffers({
            browserFallbackDirectory,
            preparedDirectoryAudio,
            activeDirectory,
            referencedBufferIds,
            signal: transaction.signal,
            isTransactionCurrent,
        });
        if (!preparedBuffers || !isTransactionCurrent()) {
            if (preparedBuffers && 'cancel' in preparedBuffers) {
                preparedBuffers.cancel();
            }
            await finalizeDirectoryReset();
            return false;
        }

        const hydrated = await hydrateLoadedProject({
            directory: activeDirectory,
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

        const audioPersistence = await persistLoadedProjectAudio({
            browserFallbackDirectory,
            activeDirectory,
            preparedBuffers,
            finalizeDirectoryReset,
            isTransactionCurrent,
        });
        if (audioPersistence.status === 'aborted') {
            return false;
        }
        const directoryDurable = audioPersistence.directoryDurable;

        await migrateActiveProjectIdentity();
        if (!isTransactionCurrent()) {
            return false;
        }

        const settledFolderLink = await settleBootFolderLink({
            detachFolderLink: sourceOutcome.detachFolderLink === true,
            backupFailed: sourceOutcome.backupFailed === true,
            bootBinding,
            browserFallbackDirectory,
            preservedBrowserBackupId: sourceOutcome.preservedBrowserBackupId,
            isTransactionCurrent,
        });
        if (!settledFolderLink) {
            return false;
        }

        flushAutomergeStorageWrites();
        const dirtyResolution = await savedProjectWitness.resolveLoadedDirtyState({
            projectId: projectStore.value?.projectId,
            hasDirectorySource: Boolean(activeDirectory || browserFallbackDirectory),
            initialMarkDirtyAfterLoad: sourceOutcome.markDirtyAfterLoad === true,
            isCurrent: isTransactionCurrent,
        });
        if (dirtyResolution.aborted) {
            return false;
        }
        clearProjectLoadingState(dirtyResolution.markDirtyAfterLoad);

        const durableOwnerId = getDurableProjectOwnerId();
        if (!isTransactionCurrent() || (!durableOwnerId && (!activeDirectory || directoryDurable))) {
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

        const mediaDir = resolveMediaActivationDirectory(activeDirectory, browserFallbackDirectory);
        if (mediaDir) {
            const mediaKeys = [...mediaDir.media.keys()];
            await projectOriginalMediaPort.activate(mediaDir.projectId, mediaKeys, isTransactionCurrent);
            if (!isTransactionCurrent()) {
                return false;
            }
        }

        // Legacy chord migration writes to CRDT persistence, and autosave
        // begins incremental persistence; both wait until a directory load has
        // finalized its replacement durability.
        if (!activeDirectory || directoryDurable) {
            if (!(await runLegacyChordTrackMigration(rootDoc, isTransactionCurrent))) {
                return false;
            }
            stopActiveAutoSave();
            setAutoSaveHandle(startCrdtAutoSave());
        }

        void restoreIncomingAudioGraph(activeDirectory, explicit, incomingRootIdentity, isTransactionCurrent);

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
