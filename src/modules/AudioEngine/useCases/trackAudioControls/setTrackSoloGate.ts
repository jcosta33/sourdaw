import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from '../engineAccess/audioEngineToken';

import type { TrackSoloGateOptions } from '../../models/AudioEngineState';

/**
 * FX-8 — apply solo-in-place gating to a track's strip.
 *
 * Distinct from {@link setTrackMute}: the mute node sits downstream of the
 * pre-fader send tap, so muting a track deliberately leaves its cue sends
 * feeding their buses. Solo gating has to stop the track everywhere, so it acts
 * on the pre-fader tap instead.
 */
export const setTrackSoloGate = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function setTrackSoloGate(trackId: string, gated: boolean, options?: TrackSoloGateOptions): void {
            if (options !== undefined) {
                audioEngine.setTrackSoloGate(trackId, gated, options);
                return;
            }
            audioEngine.setTrackSoloGate(trackId, gated);
        }
);
