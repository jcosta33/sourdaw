import { inject } from '#/infra/di/inject';
import { runAllEffects } from '#/utils/runEffects';

import { clearAllReportedLatency } from '../latencyCompensation/compensation/externalLatencyRegistry';
import { pendingNativeDeviceInserts } from '../livePlayback/pendingNativeDeviceInserts';

import { AudioEngineToken } from './audioEngineToken';

export const resetAudioGraph = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function resetAudioGraph(): void {
            runAllEffects([pendingNativeDeviceInserts.reset, () => audioEngine.resetGraph(), clearAllReportedLatency]);
        }
);
