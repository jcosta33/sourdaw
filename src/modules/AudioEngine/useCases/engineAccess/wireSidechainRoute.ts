import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from './audioEngineToken';
import { refreshSidechainAlignment } from './refreshSidechainAlignment';

// ─── Sidechain operations ──────────────────────────────────────────────────────

export const wireSidechainRoute = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function wireSidechainRoute(
            sourceTrackId: string,
            targetTrackId: string,
            targetDeviceId: string,
            tap?: 'pre-fader' | 'post-fader'
        ): void {
            audioEngine.wireSidechainRoute(sourceTrackId, targetTrackId, targetDeviceId, tap);
            // FX-5 — a freshly wired route starts with a zero-length alignment line;
            // resolve it immediately so the key is aligned from the first block rather
            // than only once the transport starts ticking.
            refreshSidechainAlignment();
        }
);
