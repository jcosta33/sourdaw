import { logger } from '#/infra/logger/appLogger';
import { branchStore } from '#/modules/CrdtDocument/stores';
import { exportSdawFile } from '#/modules/CrdtDocument/useCases';

import { projectOriginalMediaPort } from '../../../ports/projectOriginalMediaPort';
import { projectDirectory } from '../../../repositories/project/projectDirectory';
import { projectDirectoryBinding } from '../../../repositories/project/projectDirectoryBinding';
import { type buildProjectData } from '../fileIO/buildProjectData';
import { collectProjectFreezeOnlyBufferIds } from '../helpers/collectProjectFreezeOnlyBufferIds';
import { collectProjectOriginalHashes } from '../helpers/collectProjectOriginalHashes';
import { pausedProjectDirectoryWrites } from '../helpers/pausedProjectDirectoryWrites';

import { collectProjectDirectoryPcm } from './collectProjectDirectoryPcm';
import { folderSaveFailureNotice, ProjectFolderSaveError } from './folderSaveFailureNotice';
import { ProjectSnapshotSupersededError } from './ProjectSnapshotSupersededError';

const { bindProjectDirectoryRoot, loadProjectDirectoryRoot, openProjectDirectory } = projectDirectoryBinding;

export type DirectoryCommitOutcome =
    | 'none'
    | 'written'
    | 'bookmark-unreadable'
    | 'selection-cancelled'
    | 'folder-writes-paused';

type DirectoryRootSelection =
    | { status: 'none' }
    | { status: 'selected'; root: FileSystemDirectoryHandle }
    | { status: 'bookmark-unreadable'; error: unknown }
    | { status: 'selection-cancelled' };

async function selectProjectDirectoryRoot(input: {
    projectId: string;
    selectedRoot: Promise<FileSystemDirectoryHandle> | null;
    requireFolderSelection: boolean;
}): Promise<DirectoryRootSelection> {
    const { projectId, selectedRoot, requireFolderSelection } = input;
    if (selectedRoot) {
        try {
            return { status: 'selected', root: await selectedRoot };
        } catch (error) {
            // A dismissed or unavailable picker is not a failed save: the named project save
            // is what Save wrote before project folders existed, and a folder already bound
            // to this project is still its folder of record unless the caller required a new choice.
            logger.warn('[saveProject] Project folder was not selected:', error);
            if (requireFolderSelection) {
                return { status: 'selection-cancelled' };
            }
        }
    } else if (requireFolderSelection) {
        return { status: 'selection-cancelled' };
    }
    try {
        const root = await loadProjectDirectoryRoot(projectId);
        return root ? { status: 'selected', root } : { status: 'none' };
    } catch (error) {
        logger.warn('[saveProject] Project folder bookmark could not be read:', error);
        return { status: 'bookmark-unreadable', error };
    }
}

function isSaveContinuationError(error: unknown): boolean {
    return folderSaveFailureNotice
        .collectErrorChain(error)
        .some(
            (candidate) =>
                candidate instanceof ProjectSnapshotSupersededError ||
                (candidate instanceof Error && candidate.message.startsWith('[saveProject]'))
        );
}

async function runFolderStep<Result>(folderName: string, step: () => Promise<Result>): Promise<Result> {
    try {
        return await step();
    } catch (error) {
        if (isSaveContinuationError(error)) {
            throw error;
        }
        throw new ProjectFolderSaveError(folderName, folderSaveFailureNotice.classifyReason(error), error);
    }
}

export async function commitProjectDirectory({
    projectId,
    createdAt,
    recentKey,
    selectedRoot,
    requireFolderSelection,
    built,
    assertSnapshotContinuation,
}: {
    projectId: string;
    createdAt: number;
    recentKey: string;
    selectedRoot: Promise<FileSystemDirectoryHandle> | null;
    requireFolderSelection: boolean;
    built: NonNullable<Awaited<ReturnType<typeof buildProjectData>>>;
    assertSnapshotContinuation: () => void;
}): Promise<DirectoryCommitOutcome> {
    if (!selectedRoot && !requireFolderSelection && pausedProjectDirectoryWrites.isPaused(projectId)) {
        return 'folder-writes-paused';
    }
    const selection = await selectProjectDirectoryRoot({ projectId, selectedRoot, requireFolderSelection });
    if (selection.status !== 'selected') {
        // No folder was offered, chosen or bound, so the named save is the whole save;
        // an unreadable bookmark falls back to the named browser save and warns after commit.
        return selection.status;
    }
    const { root } = selection;
    assertSnapshotContinuation();
    const directory = await runFolderStep(root.name, () => openProjectDirectory(root, projectId, true));
    assertSnapshotContinuation();
    // Let a continuation refusal propagate. The folder helpers forward a
    // throwing shouldContinue unchanged, so a revision-moved snapshot keeps its
    // superseded classification instead of becoming their plain authority error.
    function isCurrent(): boolean {
        assertSnapshotContinuation();
        return true;
    }
    const originals = await projectOriginalMediaPort.capture(
        projectId,
        collectProjectOriginalHashes(built.data),
        isCurrent
    );
    assertSnapshotContinuation();
    const pcm = await collectProjectDirectoryPcm(built.requiredAudioBufferIds, isCurrent);
    assertSnapshotContinuation();
    const branchState = branchStore.value;
    const documentBlob = exportSdawFile();
    const document = new Uint8Array(await documentBlob.arrayBuffer());
    assertSnapshotContinuation();
    await runFolderStep(root.name, () =>
        projectDirectory.write({
            directory,
            projectId,
            document,
            snapshot: JSON.stringify(built.data),
            branches: branchState ? JSON.stringify(branchState) : undefined,
            media: originals.media,
            unavailableOriginals: originals.unavailable,
            pcm,
            freezeProjectIdByBufferId: new Map(
                collectProjectFreezeOnlyBufferIds(built.data).map((id) => [id, createdAt])
            ),
            isCurrent,
        })
    );
    assertSnapshotContinuation();
    await bindProjectDirectoryRoot(projectId, root, recentKey);
    pausedProjectDirectoryWrites.resume(projectId);
    assertSnapshotContinuation();
    return 'written';
}
