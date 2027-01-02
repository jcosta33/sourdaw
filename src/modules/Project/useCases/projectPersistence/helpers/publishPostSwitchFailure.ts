import { type ProjectLoadFailureState } from '../../../stores/projectLoadFailureStore';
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

function buildPostSwitchFailure(directory: PreparedProjectDirectoryRead | undefined): ProjectLoadFailureState {
    const projectId = resolveFailedProjectId(directory);
    let projectName = 'Untitled Project';
    if (directory?.projectName) {
        projectName = directory.projectName;
    } else if (projectStore.value?.name) {
        projectName = projectStore.value.name;
    }
    const failure: ProjectLoadFailureState = {
        message: 'Your previous session was closed to open this project, and the project failed to open.',
        projectName,
    };
    if (projectId) {
        failure.projectId = projectId;
    }
    return failure;
}

export function publishPostSwitchFailure(
    directory: PreparedProjectDirectoryRead | undefined,
    loadingSet: boolean
): void {
    if (!directory && !loadingSet && !projectStore.value?.loading) {
        return;
    }
    reportProjectLoadFailure(buildPostSwitchFailure(directory));
}
