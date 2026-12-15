import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from '../engineAccess/audioEngineToken';

export const addMidiFxToStrip = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function addMidiFxToStrip(trackId: string, fxId: string, fxType: 'arp' | 'velocity' | 'probability'): void {
            audioEngine.addMidiFxToStrip(trackId, fxId, fxType);
        }
);
