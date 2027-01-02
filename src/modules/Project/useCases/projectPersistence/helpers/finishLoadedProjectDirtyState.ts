import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';

import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { projectStore } from '../../../stores/projectStore';
import { type PreparedProjectDirectoryRead } from '../projectDirectoryRead';
import { markDirty } from '../saveProject/markDirty';

import { savedProjectWitness } from './savedProjectWitness';

type FinishLoadedProjectDirtyStateInput = {
    activeDirectory: PreparedProjectDirectoryRead | undefined;
    browserFallbackDirectory: PreparedProjectDirectoryRead | undefined;
    initialMarkDirtyAfterLoad: boolean | undefined;
    deferClearLoadFailure?: boolean;
    isCurrent: () => boolean;
};

function clearProjectLoadingState({
    markDirtyAfterLoad,
    deferClearLoadFailure,
}: {
    markDirtyAfterLoad: boolean;
    deferClearLoadFailure: boolean;
}): void {
    // Outside batch so clearing loading keeps the dirty tracker from flagging hydration as a user edit.
    if (!deferClearLoadFailure) {
        projectLoadFailureStore.set(null);
    }
    const project = projectStore.value;
    if (project?.loading) {
        const dirty = markDirtyAfterLoad ? true : project.dirty;
        projectStore.set({ ...project, loading: false, initialized: true, dirty });
    } else if (markDirtyAfterLoad) {
        markDirty();
    }
}

export async function finishLoadedProjectDirtyState({
    activeDirectory,
    browserFallbackDirectory,
    initialMarkDirtyAfterLoad,
    deferClearLoadFailure = false,
    isCurrent,
}: FinishLoadedProjectDirtyStateInput): Promise<boolean> {
    flushAutomergeStorageWrites();
    const dirtyResolution = await savedProjectWitness.resolveLoadedDirtyState({
        projectId: projectStore.value?.projectId,
        hasDirectorySource: Boolean(activeDirectory || browserFallbackDirectory),
        initialMarkDirtyAfterLoad: initialMarkDirtyAfterLoad === true,
        isCurrent,
    });
    if (dirtyResolution.aborted) {
        return false;
    }
    clearProjectLoadingState({ markDirtyAfterLoad: dirtyResolution.markDirtyAfterLoad, deferClearLoadFailure });
    return true;
}
