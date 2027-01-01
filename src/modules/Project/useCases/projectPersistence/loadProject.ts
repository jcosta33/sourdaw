import { logger } from '#/infra/logger/appLogger';
import { batchStoreUpdates } from '#/infra/store/createStore';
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
import { notifyUser } from '#/utils/Notification/notifyUser';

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

import { getProjectSnapshotKey } from './getProjectSnapshotKey';
import { setAutoSaveHandle } from './helpers/autoSaveHandle';
import { collectTrackStateAudioBufferIds } from './helpers/collectTrackStateAudioBufferIds';
import {
    type IncomingProjectSourceResult,
    loadIncomingProjectSource,
    type PreparedDirectoryAudio,
} from './helpers/loadIncomingProjectSource';
import { markProjectDurabilityPending } from './helpers/markProjectDurabilityPending';
import { migrateLoadedLegacyVcaGroups } from './helpers/migrateLoadedLegacyVcaGroups';
import { prepareBrowserAudioWithFolderFallback } from './helpers/prepareBrowserAudioWithFolderFallback';
import {
    type OutgoingProjectDisposition,
    type ReplacedProject,
} from './helpers/replaceCrdtProjectWithTransportStopped';
import { resetModuleStoresToDefault } from './helpers/resetModuleStoresToDefault';
import { runProjectLoadTransaction, type ProjectLoadTransaction } from './helpers/runProjectLoadTransaction';
import { stopActiveAutoSave } from './helpers/stopActiveAutoSave';
import { verifyAudioBufferReferences } from './helpers/verifyAudioBufferReferences';
import { migrateActiveProjectIdentity } from './migrateActiveProjectIdentity';
import { prepareProjectDirectoryRead, type PreparedProjectDirectoryRead } from './projectDirectoryRead';
import { readProjectIdentityTransitionDependencies } from './readProjectIdentityTransitionDependencies';
import { markDirty } from './saveProject/markDirty';
import { whenProjectIdentityTransitionDependenciesConfigured } from './whenProjectIdentityTransitionDependenciesConfigured';

const { detachProjectDirectoryLinks, loadProjectDirectoryBinding, rememberProjectDirectoryRoot } =
    projectDirectoryBinding;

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

function resolveDetachTarget(
    bootBinding: ProjectDirectoryBinding | null,
    browserFallbackDirectory: PreparedProjectDirectoryRead | undefined
): { projectId: string; recentKey: string } | null {
    if (bootBinding) {
        return { projectId: bootBinding.projectId, recentKey: bootBinding.recentKey };
    }
    if (browserFallbackDirectory) {
        return {
            projectId: browserFallbackDirectory.projectId,
            recentKey: getProjectSnapshotKey(browserFallbackDirectory.createdAt),
        };
    }
    return null;
}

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
    const preparedDirectoryAudio: PreparedDirectoryAudio | null = sourceOutcome.preparedDirectoryAudio;
    const replacedDirectory: ReplacedProject | null = sourceOutcome.replacedDirectory;
    const browserFallbackDirectory = sourceOutcome.browserFallbackDirectory;
    const markDirtyAfterLoad = sourceOutcome.markDirtyAfterLoad === true;
    const detachFolderLink = sourceOutcome.detachFolderLink === true;
    const preservedBrowserBackupId = sourceOutcome.preservedBrowserBackupId;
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

    let directoryDurable = true;
    try {
        const rootDoc = getCrdtDoc<{ chordTrack?: unknown; tracks?: unknown; loopStation?: unknown }>(DOC_PREFIX_ROOT);
        const referencedBufferIds = collectRootAudioBufferIds(rootDoc);
        const preparedBuffers = browserFallbackDirectory
            ? await prepareBrowserAudioWithFolderFallback({
                  directory: browserFallbackDirectory,
                  referencedBufferIds,
                  signal: transaction.signal,
                  isTransactionCurrent,
              })
            : (preparedDirectoryAudio ??
              (await prepareStoredProjectAudio(activeDirectory, referencedBufferIds, isTransactionCurrent)));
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

        if (browserFallbackDirectory) {
            if ('persist' in preparedBuffers && preparedBuffers.persist) {
                const persisted = await preparedBuffers.persist();
                if (!isTransactionCurrent()) {
                    return false;
                }
                if (!persisted) {
                    logger.warn('[loadProject] Fallback folder PCM could not be persisted');
                }
            }
        } else if (activeDirectory) {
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
            projectStore.set({
                ...project,
                loading: false,
                initialized: true,
                dirty: markDirtyAfterLoad ? true : project.dirty,
            });
        } else if (markDirtyAfterLoad) {
            markDirty();
        }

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

        const mediaDir =
            activeDirectory ??
            (browserFallbackDirectory && browserFallbackDirectory.media.size > 0 ? browserFallbackDirectory : undefined);
        if (mediaDir) {
            await projectOriginalMediaPort.activate(
                mediaDir.projectId,
                [...mediaDir.media.keys()],
                isTransactionCurrent
            );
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
        const detachTarget = detachFolderLink ? resolveDetachTarget(bootBinding, browserFallbackDirectory) : null;
        if (detachTarget) {
            try {
                await detachProjectDirectoryLinks(detachTarget.projectId, detachTarget.recentKey);
            } catch (detachError) {
                logger.warn('[loadProject] Failed to detach divergent project folder link:', detachError);
            }
            if (!isTransactionCurrent()) {
                return false;
            }
            notifyUser(
                'Opened the browser copy. The project folder was left untouched and unlinked so its edits are preserved.',
                'info'
            );
        } else if (bootBinding) {
            // The durable bookmark already owns this folder; a later Save uses it
            // instead of asking for the folder again.
            rememberProjectDirectoryRoot(bootBinding.projectId, bootBinding.root);
        }
        if (preservedBrowserBackupId) {
            notifyUser(
                'Opened the folder copy. The browser copy was saved in Project Backups so you can open it as a copy.',
                'info'
            );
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
