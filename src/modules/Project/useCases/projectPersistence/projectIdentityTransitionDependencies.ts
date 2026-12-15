import {
    projectIdentityTransitionConfiguration,
    type ProjectIdentityTransitionDependencies,
} from './helpers/projectIdentityTransitionConfiguration';

export function setProjectIdentityTransitionDependencies(dependencies: ProjectIdentityTransitionDependencies): void {
    projectIdentityTransitionConfiguration.apply(dependencies);
}
