import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from '../engineAccess/audioEngineToken';

export const setTrackMute = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function setTrackMute(trackId: string, muted: boolean): void {
            audioEngine.setTrackMute(trackId, muted);
        }
);
