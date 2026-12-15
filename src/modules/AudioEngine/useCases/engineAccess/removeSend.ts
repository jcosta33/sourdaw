import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from './audioEngineToken';

export const removeSend = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function removeSend(sourceTrackId: string, busId: string): void {
            audioEngine.removeSend(sourceTrackId, busId);
        }
);
