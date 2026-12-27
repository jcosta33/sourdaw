import { projectStore } from '../../stores/projectStore';
import { getProjectSnapshotKey } from '../projectPersistence/getProjectSnapshotKey';

import { getRecentProjects } from './helpers';

/** True when a Recent entry's key names the project that is open right now. */
export function isOpenProjectKey(key: string, entryProjectId?: string): boolean {
    const project = projectStore.value;
    if (project === null || getProjectSnapshotKey(project.createdAt) !== key) {
        return false;
    }
    const recentProjectId = entryProjectId ?? getRecentProjects().find((entry) => entry.key === key)?.projectId;
    if (recentProjectId !== undefined) {
        return project.projectId === recentProjectId;
    }
    return true;
}
