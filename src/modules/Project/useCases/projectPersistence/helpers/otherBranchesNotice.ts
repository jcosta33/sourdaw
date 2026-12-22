import { projectStore } from '../../../stores/projectStore';

export function otherBranchesNotice(): string {
    const name = projectStore.value?.name ?? 'this project';
    return `Joining would delete the other branches of "${name}". Switch to Main, merge what you want to keep, then delete the other branches, or join from another project.`;
}
