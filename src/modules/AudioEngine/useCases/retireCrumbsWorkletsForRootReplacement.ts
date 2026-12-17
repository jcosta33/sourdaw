import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from './engineAccess/audioEngineToken';

export const retireCrumbsWorkletsForRootReplacement = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        () =>
            audioEngine.retireCrumbsWorkletsForRootReplacement()
);
