import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { projectStore } from '../../../stores/projectStore';

/**
 * Whether a route that replaces the project owes it a save first. A clean mark
 * cannot waive it: edits to notes, automation or markers leave the mark off.
 */
export function owesSaveBeforeReplacement(): boolean {
    const project = projectStore.value;
    if (!project) {
        return false;
    }
    if (project.dirty) {
        return true;
    }
    return project.initialized && !project.loading && projectLoadFailureStore.value === null;
}
