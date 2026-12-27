import { inject } from '#/infra/di/inject';

import { type AudioPreviewIntent } from '../models/AudioPreviewIntent';

import { AudioEngineToken } from './engineAccess/audioEngineToken';

type AudioPreviewTonePlayback = { stop: () => void; ready: Promise<void> };

/** Sound a preview tone under the gesture that admitted it; null when the intent no longer holds. */
export const playAudioPreviewTone = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function playAudioPreviewTone(
            frequency: number,
            durationSeconds: number,
            intent: AudioPreviewIntent
        ): AudioPreviewTonePlayback | null {
            return audioEngine.playAudioPreviewTone(frequency, durationSeconds, intent);
        }
);
