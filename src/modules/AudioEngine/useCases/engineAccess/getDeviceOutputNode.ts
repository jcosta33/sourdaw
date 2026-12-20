import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from './audioEngineToken';

export const getDeviceOutputNode = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function getDeviceOutputNode(deviceId: string): AudioNode | null {
            return audioEngine.findDeviceOutputNode(deviceId);
        }
);
