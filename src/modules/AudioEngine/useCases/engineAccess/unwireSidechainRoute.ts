import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from './audioEngineToken';

export const unwireSidechainRoute = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function unwireSidechainRoute(sourceTrackId: string, targetDeviceId: string): void {
            audioEngine.unwireSidechainRoute(sourceTrackId, targetDeviceId);
        }
);
