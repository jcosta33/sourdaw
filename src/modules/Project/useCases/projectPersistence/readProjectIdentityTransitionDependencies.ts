import {
    projectIdentityTransitionConfiguration,
    type ProjectIdentityTransitionDependencies,
} from './helpers/projectIdentityTransitionConfiguration';

export function readProjectIdentityTransitionDependencies(): ProjectIdentityTransitionDependencies {
    return projectIdentityTransitionConfiguration.require();
}
