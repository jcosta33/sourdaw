import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from './engineAccess/audioEngineToken';
import { engineDeviceCollaborators } from './engineDeviceCollaborators';

/** Startup wiring: hands the live engine the use cases its device graph writes through. */
export const initEngineDeviceCollaborators = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function initEngineDeviceCollaborators(): void {
            audioEngine.setUseCaseDeviceCollaborators(engineDeviceCollaborators);
        }
);
