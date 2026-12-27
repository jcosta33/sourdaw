import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from './audioEngineToken';

// ─── Bus operations ────────────────────────────────────────────────────────────

export const ensureBusStrip = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function ensureBusStrip(busId: string): void {
            audioEngine.ensureBusStrip(busId);
        }
);
