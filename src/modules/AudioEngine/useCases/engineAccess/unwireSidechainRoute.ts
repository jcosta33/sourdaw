import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from './audioEngineToken';
import { refreshRouteDelays } from './refreshRouteDelays';

export const unwireSidechainRoute = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function unwireSidechainRoute(sourceTrackId: string, targetDeviceId: string): void {
            audioEngine.unwireSidechainRoute(sourceTrackId, targetDeviceId);
            refreshRouteDelays(audioEngine);
        }
);
