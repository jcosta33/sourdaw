import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from '../engineAccess/audioEngineToken';

/**
 * Name the tracks the native live session currently sounds, which is the only
 * caller this exists for: Web Audio keeps rendering them but stops letting them
 * out, so the two engines never sound the same track at once.
 */
export const setNativeCarriedTracks = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function setNativeCarriedTracks(trackIds: ReadonlySet<string>, readNativeOutputOwned?: () => boolean): void {
            if (readNativeOutputOwned && trackIds.size > 0) {
                audioEngine.setCueNativeOwned(true);
            }
            audioEngine.setNativeCarriedTracks(trackIds);
            if (readNativeOutputOwned) {
                queueMicrotask(() => audioEngine.setCueNativeOwned(readNativeOutputOwned()));
            }
        }
);
