import { inject } from '#/infra/di/inject';
import { runAllEffects } from '#/utils/runEffects';

import { audioEngine } from '../../repositories/createWebAudioEngine';
import { clearAllReportedLatency } from '../latencyCompensation/compensation/externalLatencyRegistry';
import { pendingNativeDeviceInserts } from '../livePlayback/pendingNativeDeviceInserts';

export const resetAudioGraph = inject({ audioEngine })(
    ({ audioEngine }) =>
        function resetAudioGraph(): void {
            runAllEffects([pendingNativeDeviceInserts.reset, () => audioEngine.resetGraph(), clearAllReportedLatency]);
        }
);
