import { inject } from '#/infra/di/inject';

import { type RuntimeGraphTopologyValidator } from '../models/RuntimeGraphDelta';

import { AudioEngineToken } from './engineAccess/audioEngineToken';

/** Binds project-owned topology validation without giving AudioEngine project-store access. */
export const configureRuntimeGraphTopologyValidator = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function configureRuntimeGraphTopologyValidator(validator: RuntimeGraphTopologyValidator | null): void {
            audioEngine.setRuntimeGraphTopologyValidator(validator);
        }
);
