import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from './audioEngineToken';

export const setBusGain = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function setBusGain(busId: string, gain: number): void {
            audioEngine.setBusGain(busId, gain);
        }
);
