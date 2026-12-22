import { logger } from '#/infra/logger/appLogger';
import { packageRootDocument, prepareExternalProjectDocument } from '#/modules/CrdtDocument/useCases';
import { countSettledTakes, stopPlayback } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { isCanonicalProjectId } from '../../models/ProjectData';
import { projectLoadFailureStore, type ProjectLoadFailureState } from '../../stores/projectLoadFailureStore';

import { getProjectSnapshotKey } from './getProjectSnapshotKey';
import { detachSharedProjectFolder } from './helpers/detachSharedProjectFolder';
import { discardKeptVersion } from './helpers/discardKeptVersion';
import { isSameAsOpenProject } from './helpers/isSameAsOpenProject';
import { keepOwnSavedVersion, type KeptOwnVersion } from './helpers/keepOwnSavedVersion';
import { runProjectLoadTransaction, type ProjectLoadTransaction } from './helpers/runProjectLoadTransaction';
import { loadProject } from './loadProject';
import { pendingProjectReplacements } from './pendingProjectReplacements';
import { type PreparedProjectDirectoryRead } from './projectDirectoryRead';
import { saveProjectBeforeReplacement } from './saveProject/saveProjectBeforeReplacement';

/** `opened-without-saving`: the save failed and the user chose to leave their project unsaved. */
export type OpenSharedProjectOutcome = 'opened' | 'opened-without-saving' | 'stayed' | 'superseded' | 'failed';

type OpenSharedProjectInput = {
    /** The host's sanitized root document, saved with its full history. */
    document: Uint8Array;
    shouldContinue: () => boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The audio arrives through the session, so the source carries the document alone. */
async function readSharedProject(document: Uint8Array): Promise<PreparedProjectDirectoryRead> {
    const { projectMeta, sdaw } = packageRootDocument(document);
    if (!isRecord(projectMeta)) {
        throw new Error('Shared project has no metadata');
    }
    const { projectId, name, createdAt } = projectMeta;
    if (!isCanonicalProjectId(projectId)) {
        throw new Error('Shared project has no canonical identity');
    }
    if (typeof name !== 'string' || typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt)) {
        throw new Error('Shared project has no usable name or creation time');
    }
    const prepared = await prepareExternalProjectDocument(sdaw, projectId);
    return {
        projectId,
        projectName: name,
        createdAt,
        decodedAudioBuffers: {},
        frozenAudioBuffers: {},
        media: new Map(),
        audioArrivesFromSession: true,
        commitDocument: prepared.commit,
    };
}

/** A failure is told once: by the surface the load raised for it, otherwise by this toast. */
function notifyOpenFailure(failureBefore: ProjectLoadFailureState | null): void {
    const surfaced = projectLoadFailureStore.value !== null && projectLoadFailureStore.value !== failureBefore;
    if (!surfaced) {
        notifyUser('Could not open the shared project.', 'error');
    }
}

function announceKeptVersion(kept: KeptOwnVersion): void {
    if (kept.status === 'kept') {
        notifyUser(`Your own version of "${kept.name}" was kept as "${kept.copyName}". Find it in Recent.`, 'info');
    }
}

type SwitchToSharedProjectInput = {
    shared: PreparedProjectDirectoryRead;
    transaction: ProjectLoadTransaction;
    isStillWanted: () => boolean;
    failureBefore: ProjectLoadFailureState | null;
};

async function switchToSharedProject({
    shared,
    transaction,
    isStillWanted,
    failureBefore,
}: SwitchToSharedProjectInput): Promise<OpenSharedProjectOutcome> {
    // A take in progress is finished here, so the save below keeps it in the user's own project.
    await stopPlayback();
    if (!isStillWanted()) {
        return 'superseded';
    }
    const takesAtSave = countSettledTakes();
    const hasNoLaterTake = (): boolean => countSettledTakes() === takesAtSave;
    const outgoingProject = await saveProjectBeforeReplacement({ shouldContinue: isStillWanted });
    if (!isStillWanted()) {
        return 'superseded';
    }
    if (outgoingProject === 'stay') {
        return 'stayed';
    }

    const kept = await keepOwnSavedVersion(shared.createdAt);
    if (kept.status === 'failed') {
        notifyUser('Joining stopped: your own saved version could not be kept.', 'error');
        return 'failed';
    }

    let restoreFolderLinks: (() => Promise<void>) | undefined;
    let switched = false;
    let loaded = false;
    try {
        if (!isStillWanted()) {
            return 'superseded';
        }
        restoreFolderLinks = await detachSharedProjectFolder(shared.projectId, getProjectSnapshotKey(shared.createdAt));
        loaded = await loadProject({
            directory: {
                ...shared,
                commitDocument: (input) =>
                    shared.commitDocument({
                        ...input,
                        onAuthorityReplaced: () => {
                            switched = true;
                            input?.onAuthorityReplaced?.();
                        },
                    }),
            },
            transaction,
            explicit: true,
            outgoingProject,
            // A take that closes after the save is in no saved copy the user chose, and could be
            // written under the shared project's own key, so it keeps the user where they are.
            shouldProceed: () => isStillWanted() && hasNoLaterTake(),
        });
    } finally {
        if (!switched) {
            // The original is still under its own key, so the copy is not needed.
            if (kept.status === 'kept') {
                await discardKeptVersion(kept.copyKey);
            }
            await restoreFolderLinks?.();
        } else if (!loaded) {
            // What opened cannot be compared, so the copy stays and the user hears of it.
            announceKeptVersion(kept);
        }
    }

    if (!loaded) {
        if (!switched && !hasNoLaterTake()) {
            notifyUser(
                'Joining stopped because a recording finished while the shared project was opening. Your project is still open.',
                'warning'
            );
            return 'stayed';
        }
        if (!isStillWanted() || transaction.signal.aborted || !transaction.canActivate()) {
            return 'superseded';
        }
        notifyOpenFailure(failureBefore);
        return 'failed';
    }
    if (kept.status === 'kept') {
        if (await isSameAsOpenProject(kept.original)) {
            await discardKeptVersion(kept.copyKey);
        } else {
            announceKeptVersion(kept);
        }
    }
    return outgoingProject === 'discard' ? 'opened-without-saving' : 'opened';
}

/**
 * Open a project another person is sharing in place of the open one: the open project is saved
 * first, and a saved version under the shared project's key is kept as a copy.
 */
export async function openSharedProject({
    document,
    shouldContinue,
}: OpenSharedProjectInput): Promise<OpenSharedProjectOutcome> {
    const isStillChosen = pendingProjectReplacements.capture();
    const isStillWanted = (): boolean => shouldContinue() && isStillChosen();
    // Allocated before the first await, so a project the user opens meanwhile wins.
    const transaction = runProjectLoadTransaction({ keepsCollaborationSession: true });
    const failureBefore = projectLoadFailureStore.value;
    try {
        const shared = await readSharedProject(document);
        if (!isStillWanted() || !transaction.canActivate()) {
            return 'superseded';
        }
        return await switchToSharedProject({ shared, transaction, isStillWanted, failureBefore });
    } catch (error) {
        if (!isStillWanted()) {
            return 'superseded';
        }
        logger.error(new Error('Shared project could not be opened', { cause: error }));
        notifyOpenFailure(failureBefore);
        return 'failed';
    } finally {
        transaction.abandon();
    }
}
