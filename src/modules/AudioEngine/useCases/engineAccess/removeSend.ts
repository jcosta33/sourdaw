import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from './audioEngineToken';
import { refreshRouteDelays } from './refreshRouteDelays';

export const removeSend = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function removeSend(sourceTrackId: string, busId: string): void {
            audioEngine.removeSend(sourceTrackId, busId);
            refreshRouteDelays(audioEngine);
        }
);
