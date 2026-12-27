import { SCALE_PATTERNS } from '#/utils/Music/MusicalScale';

import { projectStore } from '../stores/projectStore';

import { markDirty } from './projectPersistence/saveProject/markDirty';

export function setProjectScaleName(scaleName: string): void {
    const project = projectStore.value;
    if (!project) {
        return;
    }

    if (!Object.hasOwn(SCALE_PATTERNS, scaleName)) {
        return;
    }

    projectStore.set({ ...project, scaleName });
    markDirty();
}
