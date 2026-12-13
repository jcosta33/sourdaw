import { createStore } from '#/infra/store/createStore';

import { type VersionControlState, createDefaultState } from '../models/ProjectVersion';
import { createVersionControlStorage } from '../repositories/createVersionControlStorage';

export type { VersionControlState };

export const versionControlStore = createStore<VersionControlState>({
    storage: createVersionControlStorage(),
    initialData: createDefaultState(),
});
