import { pendingProjectReplacements } from '../projectPersistence/pendingProjectReplacements';
import { saveProjectBeforeReplacement } from '../projectPersistence/saveProject/saveProjectBeforeReplacement';

import { isOpenProjectKey } from './isOpenProjectKey';
import { loadRecentProject, type LoadRecentProjectOutcome } from './loadRecentProject';

type OpenStoredProjectTarget = {
    readonly key: string;
    readonly projectId?: string;
};

export type OpenStoredProjectOutcome = LoadRecentProjectOutcome | 'already-open' | 'cancelled';

/** Shared safe-load route for opening a recent or stored project while a session is active. */
export async function openStoredProject(entry: OpenStoredProjectTarget): Promise<OpenStoredProjectOutcome> {
    if (isOpenProjectKey(entry.key, entry.projectId)) {
        pendingProjectReplacements.withdraw();
        return 'already-open';
    }
    const isStillChosen = pendingProjectReplacements.capture();
    const outgoingProject = await saveProjectBeforeReplacement({
        shouldContinue: isStillChosen,
        targetRecentKey: entry.key,
        targetRecentProjectId: entry.projectId,
    });
    if (outgoingProject === 'stay') {
        return 'cancelled';
    }
    if (!isStillChosen()) {
        return 'aborted';
    }
    return loadRecentProject(entry.key, { outgoingProject, shouldProceed: isStillChosen });
}
