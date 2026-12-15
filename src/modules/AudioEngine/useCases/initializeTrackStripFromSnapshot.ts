import { inject } from '#/infra/di/inject';

import { type RuntimeGraphDeltaResult } from '../models/RuntimeGraphDelta';

import { AudioEngineToken } from './engineAccess/audioEngineToken';

/** Applies only the validated, immutable live-strip baseline used by rehydration. */
export const initializeTrackStripFromSnapshot = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function initializeTrackStripFromSnapshot(snapshot: unknown): RuntimeGraphDeltaResult {
            return audioEngine.initializeTrackStripFromSnapshot(snapshot);
        }
);
