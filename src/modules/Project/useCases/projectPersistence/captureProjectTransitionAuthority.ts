import { projectTransitionEpoch } from '../../stores/projectTransitionEpoch';

import { committedProject } from './helpers/committedProjectAuthority';

/** Fresh operations capture the retained active project, not a retired load ticket. */
export function captureProjectTransitionAuthority() {
    const transition = projectTransitionEpoch.captureEditAuthority();
    const committedGeneration = committedProject.generation;
    return {
        isCurrent: (): boolean => transition.isCurrent() && committedProject.generation === committedGeneration,
    };
}
