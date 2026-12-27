import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from '../engineAccess/audioEngineToken';

export const removeMidiFxFromStrip = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function removeMidiFxFromStrip(trackId: string, fxId: string): void {
            audioEngine.removeMidiFxFromStrip(trackId, fxId);
        }
);
