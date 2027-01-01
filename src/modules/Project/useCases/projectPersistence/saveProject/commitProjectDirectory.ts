import { logger } from '#/infra/logger/appLogger';
import { exportSdawFile } from '#/modules/CrdtDocument/useCases';

import { projectOriginalMediaPort } from '../../../ports/projectOriginalMediaPort';
import { projectDirectory } from '../../../repositories/project/projectDirectory';
import { projectDirectoryBinding } from '../../../repositories/project/projectDirectoryBinding';
import { type buildProjectData } from '../fileIO/buildProjectData';
import { collectProjectFreezeOnlyBufferIds } from '../helpers/collectProjectFreezeOnlyBufferIds';
import { collectProjectOriginalHashes } from '../helpers/collectProjectOriginalHashes';

import { collectProjectDirectoryPcm } from './collectProjectDirectoryPcm';
import { folderSaveFailureNotice, ProjectFolderSaveError } from './folderSaveFailureNotice';
import { ProjectSnapshotSupersededError } from './ProjectSnapshotSupersededError';

const { bindProjectDirectoryRoot, loadProjectDirectoryRoot, openProjectDirectory } = projectDirectoryBinding;

export type DirectoryCommitOutcome = 'none' | 'written' | 'bookmark-unreadable';

type DirectoryRootSelection =
    | { status: 'none' }
    | { status: 'selected'; root: FileSystemDirectoryHandle }
    | { status: 'bookmark-unreadable'; error: unknown };

async function selectProjectDirectoryRoot(
    projectId: string,
    selectedRoot: Promise<FileSystemDirectoryHandle> | null
): Promise<DirectoryRootSelection> {
    if (selectedRoot) {
        try {
            return { status: 'selected', root: await selectedRoot };
        } catch (error) {
            // A dismissed or unavailable picker is not a failed save: the named project save
            // is what Save wrote before project folders existed, and a folder already bound
            // to this project is still its folder of record.
            logger.warn('[saveProject] Project folder was not selected:', error);
        }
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
    return (
        error instanceof ProjectSnapshotSupersededError ||
        (error instanceof Error && error.message.startsWith('[saveProject]'))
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
    built,
    assertSnapshotContinuation,
}: {
    projectId: string;
    createdAt: number;
    recentKey: string;
    selectedRoot: Promise<FileSystemDirectoryHandle> | null;
    built: NonNullable<Awaited<ReturnType<typeof buildProjectData>>>;
    assertSnapshotContinuation: () => void;
}): Promise<DirectoryCommitOutcome> {
    const selection = await selectProjectDirectoryRoot(projectId, selectedRoot);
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
    const isCurrent = (): boolean => {
        assertSnapshotContinuation();
        return true;
    };
    const originals = await projectOriginalMediaPort.capture(
        projectId,
        collectProjectOriginalHashes(built.data),
        isCurrent
    );
    assertSnapshotContinuation();
    const pcm = await collectProjectDirectoryPcm(built.requiredAudioBufferIds, isCurrent);
    assertSnapshotContinuation();
    const document = new Uint8Array(await exportSdawFile().arrayBuffer());
    assertSnapshotContinuation();
    await runFolderStep(root.name, () =>
        projectDirectory.write({
            directory,
            projectId,
            document,
            snapshot: JSON.stringify(built.data),
            media: originals.media,
            unavailableOriginals: originals.unavailable,
            pcm,
            freezeProjectIdByBufferId: new Map(collectProjectFreezeOnlyBufferIds(built.data).map((id) => [id, createdAt])),
            isCurrent,
        })
    );
    assertSnapshotContinuation();
    await bindProjectDirectoryRoot(projectId, root, recentKey);
    assertSnapshotContinuation();
    return 'written';
}
