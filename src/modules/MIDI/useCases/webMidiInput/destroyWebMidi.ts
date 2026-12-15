import { inject } from '#/infra/di/inject';
import {
    AudioEngineToken,
    discardNativeLiveHoldReleases,
    releaseNativeLiveHolds,
} from '#/modules/AudioEngine/useCases';

import { destroyWebMidi as teardownWebMidi } from '../../repositories/webMidi/lifecycle/destroyWebMidi';

import { hostedSinkMoveState } from './hostedSinkMoveState';
import { releaseLiveHoldsReportingFailure } from './releaseLiveHoldsReportingFailure';
import { releaseNativeLiveNote } from './releaseNativeLiveNote';

/**
 * Tear the live MIDI input down, with the strip access and the native-note
 * release this module owns injected into the repository teardown. The shell's
 * quit path calls this so release events route while the audio and Yeast
 * runtimes are still alive.
 *
 * What the player holds on the hosted instrument is released too, and whatever
 * release the engine could not take is then dropped, never resent later.
 */
export const destroyWebMidi = inject({
    audioEngine: AudioEngineToken,
    discardNativeLiveHoldReleases,
    releaseNativeLiveHolds,
})(
    ({ audioEngine, discardNativeLiveHoldReleases, releaseNativeLiveHolds }) =>
        function destroyWebMidi(): void {
            teardownWebMidi({
                getTrackStrip: (trackId) => audioEngine.getTrackStrip(trackId),
                releaseNativeNote: releaseNativeLiveNote,
            });
            // The input no longer reaches that sink, and the watch that
            // outlives this teardown must not release for it again.
            hostedSinkMoveState.sink = null;
            // Both queue on the session's chain in this order, so the discard
            // runs after the release attempt.
            void releaseLiveHoldsReportingFailure({ releaseNativeLiveHolds }, {});
            void discardNativeLiveHoldReleases();
        }
);
