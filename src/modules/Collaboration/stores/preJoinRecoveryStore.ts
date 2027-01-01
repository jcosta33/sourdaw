import { createStore } from '#/infra/store/createStore';

import { type RemovedPeerRecovery } from '../models/CollaborationTypes';

export const preJoinRecoveryStore = createStore<RemovedPeerRecovery[]>({
    initialData: [],
});
