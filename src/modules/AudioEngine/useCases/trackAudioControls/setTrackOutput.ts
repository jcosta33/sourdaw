import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from '../engineAccess/audioEngineToken';

export const setTrackOutput = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function setTrackOutput(
            trackId: string,
            outputId: string,
            padBinding?: { toasterParentTrackId: string; padIndex: number }
        ): void {
            audioEngine.setTrackOutput(trackId, outputId, padBinding);
        }
);
