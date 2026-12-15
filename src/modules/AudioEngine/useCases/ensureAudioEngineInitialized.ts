import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from './engineAccess/audioEngineToken';

/** Complete the current engine's cached worklet registration before building live strips. */
export const ensureAudioEngineInitialized = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function ensureAudioEngineInitialized(): Promise<void> {
            return audioEngine.initialize();
        }
);
