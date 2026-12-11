import { inject } from '#/infra/di/inject';

import { type AudioPreviewIntent } from '../models/AudioPreviewIntent';

import { AudioEngineToken } from './engineAccess/audioEngineToken';

/** Claim main-thread cancellation ownership for one ordinary audio preview gesture. */
export const beginAudioPreviewIntent = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function beginAudioPreviewIntent(): AudioPreviewIntent {
            return audioEngine.beginAudioPreviewIntent();
        }
);
