// This hook subscribes through the canonical `ProjectStoreState` type so store-shape changes reach it automatically.
import { useStore } from '#/infra/store/useStore';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';

import type { ProjectStoreState } from '#/modules/Project/stores';

const defaultState: ProjectStoreState = structuredClone(defaultProjectStoreState);

export const useProjectState = (): ProjectStoreState => {
    return useStore(projectStore, defaultState);
};
