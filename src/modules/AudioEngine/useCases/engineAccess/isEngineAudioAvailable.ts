import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from './audioEngineToken';

/** False when the engine fell back to its silent shim and no tap carries signal. */
export const isEngineAudioAvailable = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function isEngineAudioAvailable(): boolean {
            return audioEngine.isAudioAvailable();
        }
);
