import { createStore } from '#/infra/store/createStore';

import { sanitizeMixerSnapshotState, type MixerSnapshotState } from '../models/MixerSnapshotState';

import { createMixerSnapshotAutomergeStorage } from './mixerSnapshotAutomergeStorage';

export { sanitizeMixerSnapshotState, type MixerSnapshotState } from '../models/MixerSnapshotState';

export const mixerSnapshotStore = createStore<MixerSnapshotState>({
    storage: createMixerSnapshotAutomergeStorage(),
    initialData: { snapshots: [] },
    sanitize: sanitizeMixerSnapshotState,
});
