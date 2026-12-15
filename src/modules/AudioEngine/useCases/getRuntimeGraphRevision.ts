import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from './engineAccess/audioEngineToken';

export const getRuntimeGraphRevision = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function getRuntimeGraphRevision(): number {
            return audioEngine.getRuntimeGraphRevision();
        }
);
