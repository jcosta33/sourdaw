import { logger } from '#/infra/logger/appLogger';
import { packageRootDocument, prepareExternalProjectDocument } from '#/modules/CrdtDocument/useCases';
import { countSettledTakes, stopPlayback } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { classifyProjectVersion, CURRENT_PROJECT_VERSION, isCanonicalProjectId } from '../../models/ProjectData';
import { createProjectVersionTooNewError } from '../../models/ProjectVersionError';
import { projectLoadFailureStore, type ProjectLoadFailureState } from '../../stores/projectLoadFailureStore';
import { projectStore } from '../../stores/projectStore';
import { getRecentProjects } from '../recentProjects/helpers';

import { getProjectSnapshotKey } from './getProjectSnapshotKey';
import { staleJoinIdentityCleanup } from './helpers/clearStaleJoinIdentity';
import { detachSharedProjectFolder } from './helpers/detachSharedProjectFolder';
import { discardKeptVersion } from './helpers/discardKeptVersion';
import { getNewerProjectVersionMessage } from './helpers/getNewerProjectVersionMessage';
import { isNewerProjectVersionError } from './helpers/isNewerProjectVersionError';
import { isSameAsOpenProject } from './helpers/isSameAsOpenProject';
import { keepOwnSavedVersion, type KeptOwnVersion } from './helpers/keepOwnSavedVersion';
import { type OutgoingProjectDisposition } from './helpers/resetCrdtProjectWithTransportStopped';
import { runProjectLoadTransaction, type ProjectLoadTransaction } from './helpers/runProjectLoadTransaction';
import { watchOutgoingProject } from './helpers/watchOutgoingProject';
import { loadProject } from './loadProject';
import { pendingProjectReplacements } from './pendingProjectReplacements';
import { type PreparedProjectDirectoryRead } from './projectDirectoryRead';
import { confirmBranchLoss } from './saveProject/confirmBranchLoss';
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
    const { projectMeta, sdaw, version } = packageRootDocument(document);
    if (classifyProjectVersion(version).status === 'too-new') {
        throw createProjectVersionTooNewError(
            `Shared project version ${String(version)} requires a newer version of Sourdaw`
        );
    }
    if (!isRecord(projectMeta)) {
        throw new TypeError('Shared project has no metadata');
    }
    const { projectId, name, createdAt } = projectMeta;
    if (!isCanonicalProjectId(projectId)) {
        throw new TypeError('Shared project has no canonical identity');
    }
    if (typeof name !== 'string' || typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt)) {
        throw new TypeError('Shared project has no usable name or creation time');
    }
    const prepared = await prepareExternalProjectDocument(sdaw, projectId, {
        maxSupportedDocumentVersion: CURRENT_PROJECT_VERSION,
    });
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

/** Say where what the user had under the shared project's identity is now. */
function announceOwnCopies(kept: KeptOwnVersion | null, folderCopyName: string | null): void {
    const messages: string[] = [];
    if (kept?.status === 'kept') {
        messages.push(`Your own version of "${kept.name}" was kept as "${kept.copyName}". Find it in Recent.`);
    }
    if (folderCopyName !== null) {
        messages.push(
            `Your own copy of "${folderCopyName}" in its folder was not changed. Use Open Project Folder to open it.`
        );
    }
    if (messages.length > 0) {
        notifyUser(messages.join(' '), 'info');
    }
}

/** Nothing switched: the original is still under its own key, so the copy is not needed. */
async function undoPreparation(kept: KeptOwnVersion, restoreFolderLinks: () => Promise<void>): Promise<void> {
    if (kept.status === 'kept') {
        await discardKeptVersion(kept);
    }
    await restoreFolderLinks();
}

/** Once the shared project is open: drop a copy that holds nothing different, and say what is left. */
async function settleKeptVersion(
    kept: KeptOwnVersion,
    copyWasSameAsOpen: boolean,
    folderCopyName: string | null
): Promise<void> {
    if (kept.status === 'kept' && copyWasSameAsOpen) {
        await discardKeptVersion(kept);
        announceOwnCopies(null, folderCopyName);
        return;
    }
    announceOwnCopies(kept, folderCopyName);
}

async function settleOpenedSharedProject(
    shared: PreparedProjectDirectoryRead,
    kept: Exclude<KeptOwnVersion, { status: 'failed' }>,
    folderCopyName: string | null,
    outgoingProject: OutgoingProjectDisposition
): Promise<OpenSharedProjectOutcome> {
    const sharedKey = getProjectSnapshotKey(shared.createdAt);
    const openedProjectId = projectStore.value?.projectId;
    const copyWasSameAsOpen = kept.status === 'kept' ? await isSameAsOpenProject(kept.original) : false;
    const staleIdentityCleared = await staleJoinIdentityCleanup.clearAfterJoin({
        sharedKey,
        kept,
        openedProjectId,
        keptCopyKey: kept.status === 'kept' && !copyWasSameAsOpen ? kept.copyKey : null,
    });
    await settleKeptVersion(kept, copyWasSameAsOpen, folderCopyName);
    if (!staleIdentityCleared) {
        notifyUser(
            'The shared project opened, but the saved version from before joining could not be cleared. Saving it may be refused; try joining again if your next save fails.',
            'error'
        );
    }
    return outgoingProject === 'discard' ? 'opened-without-saving' : 'opened';
}

type ExplainUnloadedInput = {
    stopNotice: string | null;
    transaction: ProjectLoadTransaction;
    isStillWanted: () => boolean;
    failureBefore: ProjectLoadFailureState | null;
};

function explainUnloaded({
    stopNotice,
    transaction,
    isStillWanted,
    failureBefore,
}: ExplainUnloadedInput): OpenSharedProjectOutcome {
    if (stopNotice !== null) {
        notifyUser(stopNotice, 'warning');
        return 'stayed';
    }
    if (!isStillWanted() || transaction.signal.aborted || !transaction.canActivate()) {
        return 'superseded';
    }
    notifyOpenFailure(failureBefore);
    return 'failed';
}

type SwitchToSharedProjectInput = {
    shared: PreparedProjectDirectoryRead;
    transaction: ProjectLoadTransaction;
    isStillWanted: () => boolean;
    failureBefore: ProjectLoadFailureState | null;
};

type PreparedOutgoingProject =
    | { outcome: OpenSharedProjectOutcome }
    | {
          outcome: null;
          outgoingProject: Exclude<Awaited<ReturnType<typeof saveProjectBeforeReplacement>>, 'stay'>;
          kept: Exclude<KeptOwnVersion, { status: 'failed' }>;
          watch: ReturnType<typeof watchOutgoingProject>;
      };

/** A save only logs a failed Recent write, and an unlisted project is one the user cannot reopen. */
function unlistedOpenProjectName(): string | null {
    const project = projectStore.value;
    if (!project) {
        return null;
    }
    const key = getProjectSnapshotKey(project.createdAt);
    const listed = getRecentProjects().some((entry) => entry.key === key);
    return listed ? null : project.name;
}

/** Save the open project and copy what the shared one would overwrite, or say why not to go on. */
async function prepareOutgoingProject(
    sharedCreatedAt: number,
    isStillWanted: () => boolean
): Promise<PreparedOutgoingProject> {
    // Ask before stopping playback or saving: #9167's Cancel leaves the open project, its branches,
    // its unsaved mark and playback as they were.
    if ((await confirmBranchLoss({ shouldContinue: isStillWanted })) === 'stay') {
        return { outcome: 'stayed' };
    }
    // A take in progress is finished here, so the save below keeps it in the user's own project.
    await stopPlayback();
    if (!isStillWanted()) {
        return { outcome: 'superseded' };
    }
    const takesAtSave = countSettledTakes();
    const outgoingProject = await saveProjectBeforeReplacement({
        shouldContinue: isStillWanted,
        branchLossAlreadyApproved: true,
    });
    if (!isStillWanted()) {
        return { outcome: 'superseded' };
    }
    if (outgoingProject === 'stay') {
        return { outcome: 'stayed' };
    }
    // Capture what the save closed before anything else can await: an edit made
    // while the own version is copied must stay later than this baseline.
    const watch = watchOutgoingProject(takesAtSave, outgoingProject);
    const unlistedName = outgoingProject === 'save-closed-takes' ? unlistedOpenProjectName() : null;
    if (unlistedName !== null) {
        notifyUser(
            `Joining stopped: "${unlistedName}" was saved but could not be added to Recent. Your project is still open.`,
            'error'
        );
        return { outcome: 'stayed' };
    }
    const kept = await keepOwnSavedVersion(sharedCreatedAt);
    if (kept.status === 'failed') {
        notifyUser('Joining stopped: your own saved version could not be kept.', 'error');
        return { outcome: 'failed' };
    }
    return { outcome: null, outgoingProject, kept, watch };
}

async function switchToSharedProject({
    shared,
    transaction,
    isStillWanted,
    failureBefore,
}: SwitchToSharedProjectInput): Promise<OpenSharedProjectOutcome> {
    const prepared = await prepareOutgoingProject(shared.createdAt, isStillWanted);
    if (prepared.outcome !== null) {
        return prepared.outcome;
    }
    const { outgoingProject, kept, watch } = prepared;

    let folder: Awaited<ReturnType<typeof detachSharedProjectFolder>> = {
        folderCopyName: null,
        restore: () => Promise.resolve(),
    };
    // Properties, because values set only inside the callbacks below read as always false.
    const replacement = { switched: false, declinedByUser: false };
    let loaded = false;
    try {
        if (!isStillWanted()) {
            return 'superseded';
        }
        folder = await detachSharedProjectFolder(
            shared.projectId,
            getProjectSnapshotKey(shared.createdAt),
            shared.projectName
        );
        loaded = await loadProject({
            directory: {
                ...shared,
                commitDocument: (input) =>
                    shared.commitDocument({
                        ...input,
                        onAuthorityReplaced: () => {
                            replacement.switched = true;
                            input?.onAuthorityReplaced?.();
                        },
                    }),
            },
            transaction,
            explicit: true,
            outgoingProject,
            // Work that lands after the save is in no saved copy the user chose, and a take could
            // be written under the shared project's own key, so it keeps the user where they are.
            shouldProceed: () => isStillWanted() && watch.isUnchanged(),
            onUserDeclined: () => {
                replacement.declinedByUser = true;
            },
        });
    } finally {
        if (!replacement.switched) {
            await undoPreparation(kept, folder.restore);
        } else if (!loaded) {
            await staleJoinIdentityCleanup.clearAfterJoin({
                sharedKey: getProjectSnapshotKey(shared.createdAt),
                kept,
                openedProjectId: shared.projectId,
                keptCopyKey: kept.status === 'kept' ? kept.copyKey : null,
            });
            // What opened cannot be compared, so the copy stays and the user hears of it.
            announceOwnCopies(kept, folder.folderCopyName);
        }
    }

    if (!loaded) {
        if (replacement.declinedByUser) {
            return 'stayed';
        }
        const stopNotice = replacement.switched ? null : watch.stopNotice();
        return explainUnloaded({ stopNotice, transaction, isStillWanted, failureBefore });
    }
    return settleOpenedSharedProject(shared, kept, folder.folderCopyName, outgoingProject);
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
    function isStillWanted(): boolean {
        return shouldContinue() && isStillChosen();
    }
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
        if (isNewerProjectVersionError(error)) {
            logger.warn('Refused newer shared project version', error);
            notifyUser(getNewerProjectVersionMessage(), 'error');
            return 'failed';
        }
        logger.error(new Error('Shared project could not be opened', { cause: error }));
        notifyOpenFailure(failureBefore);
        return 'failed';
    } finally {
        transaction.abandon();
    }
}
