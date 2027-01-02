import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { projectStore } from '../../../stores/projectStore';
import { markDirty } from '../saveProject/markDirty';

export function clearProjectLoadingState(markDirtyAfterLoad: boolean): void {
    // Outside batch so clearing loading keeps the dirty tracker from flagging hydration as a user edit.
    projectLoadFailureStore.set(null);
    const project = projectStore.value;
    if (project?.loading) {
        const dirty = markDirtyAfterLoad ? true : project.dirty;
        projectStore.set({ ...project, loading: false, initialized: true, dirty });
    } else if (markDirtyAfterLoad) {
        markDirty();
    }
}
