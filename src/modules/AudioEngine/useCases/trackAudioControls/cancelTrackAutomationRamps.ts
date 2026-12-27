import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from '../engineAccess/audioEngineToken';

/**
 * RT-5: cancel pending live-automation ramps on every track's fader gain and
 * pan, holding each at its current value. Called on transport stop so a ramp
 * scheduled toward a compensated future time cannot land after playback ends.
 */
export const cancelTrackAutomationRamps = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function cancelTrackAutomationRamps(): void {
            audioEngine.cancelTrackAutomationRamps();
        }
);
