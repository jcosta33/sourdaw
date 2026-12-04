import { inject } from '#/infra/di/inject';

import { type AudioPreviewIntent } from '../models/AudioPreviewIntent';
import { audioEngine } from '../repositories/createWebAudioEngine';

type AudioPreviewTonePlayback = { stop: () => void; ready: Promise<void> };

/** Sound a preview tone under the gesture that admitted it; null when the intent no longer holds. */
export const playAudioPreviewTone = inject({ audioEngine })(
    ({ audioEngine }) =>
        function playAudioPreviewTone(
            frequency: number,
            durationSeconds: number,
            intent: AudioPreviewIntent
        ): AudioPreviewTonePlayback | null {
            return audioEngine.playAudioPreviewTone(frequency, durationSeconds, intent);
        }
);
