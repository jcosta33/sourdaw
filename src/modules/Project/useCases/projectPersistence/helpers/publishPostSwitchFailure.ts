import { projectStore } from '../../../stores/projectStore';
import { reportProjectLoadFailure } from '../../reportProjectLoadFailure';
import { type PreparedProjectDirectoryRead } from '../projectDirectoryRead';

function resolveFailedProjectId(directory: PreparedProjectDirectoryRead | undefined): string | undefined {
    if (directory?.projectId) {
        return directory.projectId;
    }
    const project = projectStore.value;
    if (project?.initialized) {
        return project.projectId;
    }
    return undefined;
}

function resolveFailedProjectName(directory: PreparedProjectDirectoryRead | undefined): string {
    if (directory?.projectName) {
        return directory.projectName;
    }
    return projectStore.value?.name || 'Untitled Project';
}

/** Publish a blocking load-failure state if a post-switch failure destroyed the previous session. */
export function publishPostSwitchFailure(
    directory: PreparedProjectDirectoryRead | undefined,
    loadingSet: boolean
): void {
    if (!directory && !loadingSet && !projectStore.value?.loading) {
        return;
    }
    const projectId = resolveFailedProjectId(directory);
    const projectName = resolveFailedProjectName(directory);
    if (projectId) {
        reportProjectLoadFailure({
            message: 'Your previous session was closed to open this project, and the project failed to open.',
            projectName,
            projectId,
        });
        return;
    }
    reportProjectLoadFailure({
        message: 'Your previous session was closed to open this project, and the project failed to open.',
        projectName,
    });
}
