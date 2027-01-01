import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from './engineAccess/audioEngineToken';

export const initializeRetiredCrumbsFromSnapshot = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        (snapshot: unknown, token: symbol) =>
            audioEngine.initializeRetiredCrumbsFromSnapshot(snapshot, token)
);
