import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from '../engineAccess/audioEngineToken';

export const updateMidiFxBypass = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function updateMidiFxBypass(trackId: string, fxId: string, bypassed: boolean): void {
            audioEngine.updateMidiFxBypass(trackId, fxId, bypassed);
        }
);
