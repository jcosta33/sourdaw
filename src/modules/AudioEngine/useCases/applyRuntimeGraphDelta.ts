import { inject } from '#/infra/di/inject';

import { type RuntimeGraphDeltaResult } from '../models/RuntimeGraphDelta';

import { AudioEngineToken } from './engineAccess/audioEngineToken';

export const applyRuntimeGraphDelta = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function applyRuntimeGraphDelta(delta: unknown): RuntimeGraphDeltaResult {
            return audioEngine.applyRuntimeGraphDelta(delta);
        }
);
