import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from './audioEngineToken';

export const waitForDevices = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function waitForDevices(): ReturnType<typeof audioEngine.waitForDevices> {
            return audioEngine.waitForDevices();
        }
);
