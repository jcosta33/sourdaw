import { inject } from '#/infra/di/inject';

import { type RuntimeGraphProjectRevisionValidator } from '../models/RuntimeGraphDelta';

import { AudioEngineToken } from './engineAccess/audioEngineToken';

/**
 * Binds project freshness at composition time without giving AudioEngine a
 * dependency on the CRDT document or its stores.
 */
export const configureRuntimeGraphProjectRevisionValidator = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function configureRuntimeGraphProjectRevisionValidator(
            validator: RuntimeGraphProjectRevisionValidator | null
        ): void {
            audioEngine.setRuntimeGraphProjectRevisionValidator(validator);
        }
);
