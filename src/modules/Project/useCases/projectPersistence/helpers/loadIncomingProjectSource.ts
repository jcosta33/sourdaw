import { logger } from '#/infra/logger/appLogger';
import { getAudioContext, importCachedAudioBuffers } from '#/modules/AudioEngine/useCases';
import { loadCrdtProject } from '#/modules/CrdtDocument/useCases';

import { CURRENT_PROJECT_VERSION } from '../../../models/ProjectData';
import { projectOriginalMediaPort } from '../../../ports/projectOriginalMediaPort';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { finishProjectLoading } from '../../finishProjectLoading';
import { type PreparedProjectDirectoryRead } from '../projectDirectoryRead';

import { markOutgoingProjectDirtyAfterAbort } from './markOutgoingProjectDirtyAfterAbort';
import { type OutgoingProjectDisposition, type ReplacedProject } from './replaceCrdtProjectWithTransportStopped';
import { type BootDirectorySourceDecision, resolveBootDirectorySource } from './resolveBootDirectorySource';
import { retainedProjectTransition } from './retainedProjectTransition';
import { type ProjectLoadTransaction } from './runProjectLoadTransaction';
import { switchToDirectoryDocument } from './switchToDirectoryDocument';
import { unsavedClosedTakes } from './unsavedClosedTakes';

export type PreparedDirectoryAudio = NonNullable<Awaited<ReturnType<typeof importCachedAudioBuffers>>>;

type DirectoryLoadOutcome =
    | { status: 'aborted' }
    | { status: 'declined' }
    | {
          status: 'ready';
          preparedDirectoryAudio: PreparedDirectoryAudio | null;
          replacedDirectory: ReplacedProject;
          loadingSetByThisLoad: boolean;
      };

export type IncomingProjectSourceResult =
    | { status: 'aborted' }
    | { status: 'declined' }
    | {
          status: 'ready';
          preparedDirectoryAudio: PreparedDirectoryAudio | null;
          replacedDirectory: ReplacedProject | null;
          loadingSetByThisLoad: boolean;
          browserFallbackDirectory?: PreparedProjectDirectoryRead;
          markDirtyAfterLoad?: boolean;
          detachFolderLink?: boolean;
          backupFailed?: boolean;
          preservedBrowserBackupId?: string;
      };

function restoreRetainedProjectOnAbort(transaction: ProjectLoadTransaction): void {
    if (!transaction.isCurrent() && !transaction.canActivate()) {
        return;
    }
    if (retainedProjectTransition.restoreAfterAbort(transaction)) {
        markOutgoingProjectDirtyAfterAbort();
    }
}

async function prepareLoadProjectTransaction({
    transaction,
    yieldsToInFlight,
    canContinue,
}: {
    transaction: ProjectLoadTransaction;
    yieldsToInFlight: boolean;
    canContinue: () => boolean;
}): Promise<boolean> {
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

/**
 * Null when the load may not proceed. `audio` is null for a shared project, which brings none:
 * what this browser holds of it is read from storage, as an ordinary load reads it.
 */
async function prepareDirectoryAudio(
    directory: PreparedProjectDirectoryRead,
    canProceedBeforeSwitch: () => boolean,
    isTransactionCurrent: () => boolean,
    signal: AbortSignal
): Promise<{ audio: PreparedDirectoryAudio | null } | null> {
    await projectOriginalMediaPort.restore(
        directory.projectId,
        directory.media,
        canProceedBeforeSwitch,
        'committed-folder'
    );
    if (!canProceedBeforeSwitch()) {
        return null;
    }
    if (directory.audioArrivesFromSession || directory.audioFromBrowserStorage) {
        return { audio: null };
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
    if (!prepared || !canProceedBeforeSwitch()) {
        return null;
    }
    return { audio: prepared };
}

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
        const prepared = await prepareDirectoryAudio(
            directory,
            canProceedBeforeSwitch,
            isTransactionCurrent,
            transaction.signal
        );
        if (!prepared) {
            restoreRetainedProjectOnAbort(transaction);
            return { status: 'aborted' };
        }
        preparedDirectoryAudio = prepared.audio;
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
    if (switched.status === 'declined') {
        return { status: 'declined' };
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
        const loaded = await loadCrdtProject({
            shouldCommit: canProceedBeforeSwitch,
            maxSupportedDocumentVersion: CURRENT_PROJECT_VERSION,
        });
        if (!loaded) {
            restoreRetainedProjectOnAbort(transaction);
            if (!canProceedBeforeSwitch()) {
                return false;
            }
            if (projectLoadFailureStore.value === null) {
                finishProjectLoading();
            }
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

async function loadDirectoryWithBootDecision({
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
}): Promise<IncomingProjectSourceResult> {
    let decision: BootDirectorySourceDecision;
    try {
        decision = await resolveBootDirectorySource({
            directory,
            explicit,
            canProceedBeforeSwitch,
        });
    } catch (error) {
        restoreRetainedProjectOnAbort(transaction);
        if (!canProceedBeforeSwitch()) {
            return { status: 'aborted' };
        }
        throw error;
    }
    if (decision.mode === 'aborted') {
        restoreRetainedProjectOnAbort(transaction);
        return { status: 'aborted' };
    }
    if (decision.mode === 'browser') {
        const fallbackLoaded = await loadIncomingCrdtFallback({
            outgoingProject,
            canProceedBeforeSwitch,
            isTransactionCurrent,
            transaction,
        });
        if (!fallbackLoaded) {
            return { status: 'aborted' };
        }
        const result: IncomingProjectSourceResult = {
            status: 'ready',
            preparedDirectoryAudio: null,
            replacedDirectory: null,
            loadingSetByThisLoad: false,
            browserFallbackDirectory: directory,
            markDirtyAfterLoad: decision.markDirty,
            detachFolderLink: decision.detachFolderLink,
        };
        if (decision.backupFailed) {
            result.backupFailed = true;
        }
        return result;
    }
    const outcome = await loadIncomingDirectorySource({
        directory,
        explicit,
        outgoingProject,
        canProceedBeforeSwitch,
        isTransactionCurrent,
        transaction,
    });
    if (outcome.status !== 'ready') {
        return outcome;
    }
    if (decision.preservedBrowserBackupId !== undefined) {
        return { ...outcome, preservedBrowserBackupId: decision.preservedBrowserBackupId };
    }
    return outcome;
}

export async function loadIncomingProjectSource({
    directory,
    explicit,
    outgoingProject,
    yieldsToInFlight,
    canContinue,
    canProceedBeforeSwitch,
    isTransactionCurrent,
    transaction,
}: {
    directory: PreparedProjectDirectoryRead | undefined;
    explicit: boolean;
    outgoingProject: OutgoingProjectDisposition | undefined;
    yieldsToInFlight: boolean;
    canContinue: () => boolean;
    canProceedBeforeSwitch: () => boolean;
    isTransactionCurrent: () => boolean;
    transaction: ProjectLoadTransaction;
}): Promise<IncomingProjectSourceResult> {
    if (!(await prepareLoadProjectTransaction({ transaction, yieldsToInFlight, canContinue }))) {
        return { status: 'aborted' };
    }
    if (directory) {
        return loadDirectoryWithBootDecision({
            directory,
            explicit,
            outgoingProject,
            canProceedBeforeSwitch,
            isTransactionCurrent,
            transaction,
        });
    }
    const fallbackLoaded = await loadIncomingCrdtFallback({
        outgoingProject,
        canProceedBeforeSwitch,
        isTransactionCurrent,
        transaction,
    });
    if (!fallbackLoaded) {
        return { status: 'aborted' };
    }
    return {
        status: 'ready',
        preparedDirectoryAudio: null,
        replacedDirectory: null,
        loadingSetByThisLoad: false,
    };
}
