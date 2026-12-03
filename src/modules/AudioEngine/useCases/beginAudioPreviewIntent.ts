import { inject } from '#/infra/di/inject';

import { type AudioPreviewIntent } from '../models/AudioPreviewIntent';
import { audioEngine } from '../repositories/createWebAudioEngine';

/** Claim main-thread cancellation ownership for one ordinary audio preview gesture. */
export const beginAudioPreviewIntent = inject({ audioEngine })(
    ({ audioEngine }) =>
        function beginAudioPreviewIntent(): AudioPreviewIntent {
            return audioEngine.beginAudioPreviewIntent();
        }
);
